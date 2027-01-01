'use strict'

const { inspect, types } = require('node:util')
const tds = require('tedious')

// tedious 19 trusts some of what a server sends before it checks it. tedious 20 has the fixes, but
// needs Node 22 and there is no fixed 19.x, so the same checks are made here for tedious 19:
//
// - GHSA-wj7m-ffj3-574h: logs in without encryption if the server declines it (fixed in 20.3.7)
// - GHSA-2mw9-3rwf-qwcg: hangs on an invalid packet size (fixed in 20.4.1)
// - GHSA-wwm4-gmj2-446j: hangs on a malformed sql_variant value (fixed in 20.6.0)
//
// Remove this file when tedious 19 is no longer supported.

// the packet sizes the TDS protocol allows
const MIN_PACKET_SIZE = 512
const MAX_PACKET_SIZE = 32767

// the lengths a sql_variant value can have. They count its base type and its properties
const MIN_VARIANT_LENGTH = 2
const MAX_VARIANT_LENGTH = 8016

// the options of the connections that have the checks. tedious reads every value with the options of
// its connection, which tell these connections from the ones an app makes with tedious itself
const guardedOptions = new WeakSet()

// the bytes of properties a sql_variant value has, for the base types that have any
const VARIANT_PROPERTIES = {
  Time: 1,
  DateTime2: 1,
  DateTimeOffset: 1,
  DecimalN: 2,
  NumericN: 2,
  Binary: 2,
  VarBinary: 2,
  Char: 7,
  VarChar: 7,
  NChar: 7,
  NVarChar: 7
}

function isTedious19 () {
  try {
    return require('tedious/package.json').version.startsWith('19.')
  } catch {
    // every 19.x lets its package.json be read, so this is a later version
    return false
  }
}

/**
 * Makes tedious throw on a sql_variant value that is not valid:
 *
 * - when the properties are longer than the value, tedious can take the rest of the value to have a
 *   negative length. That can move it back to the start of the row, which it then reads forever
 * - when the value cannot have that length or those properties, tedious can wait for data that never
 *   arrives, or read the wrong bytes as the value
 * - when the value ends before or after its length does, tedious reads what follows it wrongly
 */
function guardVariants () {
  const { TYPE } = require('tedious/lib/data-type')
  const valueParser = require('tedious/lib/value-parser')
  const { readValue } = valueParser

  valueParser.readValue = function (buffer, offset, metadata, options) {
    // a value starts with its length (4 bytes), its base type (1 byte) and the length of its
    // properties (1 byte). When they have not all arrived, tedious waits and reads the value again
    if (!guardedOptions.has(options) || metadata.type.name !== 'Variant' || buffer.length < offset + 4) {
      return readValue.call(this, buffer, offset, metadata, options)
    }

    const length = buffer.readUInt32LE(offset)
    // a length of 0 is NULL, which has no base type or properties
    if (length === 0) return readValue.call(this, buffer, offset, metadata, options)

    if (length < MIN_VARIANT_LENGTH || length > MAX_VARIANT_LENGTH) {
      throw new Error(`Server sent an invalid sql_variant value: its length is ${length} bytes (must be between ${MIN_VARIANT_LENGTH} and ${MAX_VARIANT_LENGTH})`)
    }
    if (buffer.length >= offset + 5) {
      const baseType = buffer.readUInt8(offset + 4)
      const type = TYPE[baseType]
      if (type === undefined) {
        throw new Error(`Server sent an invalid sql_variant value: unknown base type ${baseType}`)
      }
      if (buffer.length >= offset + 6) {
        const propertiesLength = buffer.readUInt8(offset + 5)
        if (propertiesLength + 2 > length) {
          throw new Error(`Server sent an invalid sql_variant value: ${propertiesLength} property bytes do not fit in a length of ${length} bytes`)
        }
        const expectedLength = VARIANT_PROPERTIES[type.name] || 0
        if (propertiesLength !== expectedLength) {
          throw new Error(`Server sent an invalid sql_variant value: ${propertiesLength} property bytes for type ${type.name} (must be ${expectedLength})`)
        }
      }
    }

    const result = readValue.call(this, buffer, offset, metadata, options)
    const actualLength = result.offset - offset - 4
    if (actualLength !== length) {
      throw new Error(`Server sent an invalid sql_variant value: its length is ${length} bytes, but the value takes ${actualLength} bytes`)
    }
    return result
  }
}

function guardLogin (connection) {
  const { sendLogin7Packet } = connection

  connection.sendLogin7Packet = function () {
    // 'strict' encrypts the socket before anything is sent on it, so there is nothing to negotiate
    if (this.config.options.encrypt === true && !this.messageIo.tlsNegotiationComplete) {
      throw new tds.ConnectionError("Server did not negotiate encryption, but the 'encrypt' config option is set to `true`. Set 'encrypt' to `false` to allow unencrypted connections.", 'EENCRYPT')
    }
    return sendLogin7Packet.call(this)
  }
}

function isError (value) {
  try {
    // an error from another realm, such as a vm context, is not an instance of this Error
    return value instanceof Error || types.isNativeError(value)
  } catch {
    // a proxy can throw when its prototype is read
    return false
  }
}

/**
 * Gives an error for anything a listener can throw. A stream gives no 'error' event for a falsy
 * value, and a value such as a symbol cannot be the message of an error.
 */
function toError (thrown) {
  if (isError(thrown)) return thrown
  if (typeof thrown === 'string' && thrown !== '') return new Error(thrown, { cause: thrown })
  // what an object or a function holds is not put in the message, as messages are often logged. To
  // inspect one can also run its own code, which can throw
  const isObject = typeof thrown === 'function' || (typeof thrown === 'object' && thrown !== null)
  const description = isObject ? `a value of type ${typeof thrown}` : inspect(thrown)
  return new Error(`A listener threw ${description} instead of an error`, { cause: thrown })
}

function guardResponses (connection) {
  const { createTokenStreamParser } = connection

  connection.createTokenStreamParser = function (message, handler) {
    const parser = createTokenStreamParser.call(this, message, handler)

    const fail = err => {
      // the parser can be waiting for more of the response, and it cannot fail until that wait
      // ends. The server decides if more arrives, so the response is ended first
      message.destroy()
      parser.parser.destroy(toError(err))
    }

    // tedious 19 does not listen for the errors of the stream that reads a response, so one crashes
    // the process. This gives the error to what waits for the response, and closes the connection
    parser.parser.on('error', err => {
      // the request has already failed with an earlier error
      if (this.closed) return
      if (this.state !== this.STATE.SENT_ATTENTION && parser.listenerCount('error') > 0) {
        // connecting: tedious waits on the parser, and destroys the socket when that fails
        parser.emit('error', this.wrapSocketError(err))
      } else {
        // connected: tedious fails the request and closes the connection on a socket error
        this.socket.destroy(err)
      }
    })

    // an error thrown while a token is handled reaches the listener above, unless the request was
    // paused before that token. The stream then does not catch it, so it is caught here
    const [handleToken] = parser.parser.listeners('data')
    parser.parser.removeListener('data', handleToken)
    parser.parser.on('data', token => {
      try {
        handleToken(token)
      } catch (err) {
        fail(err)
      }
    })

    // a response that fails after a cancel or a timeout closes the connection, but tedious can still
    // read the answer to the cancel, and it then crashes the process as the request is gone
    parser.parser.prependListener('end', () => {
      if (this.closed) handler.attentionReceived = false
    })

    const { onPacketSizeChange } = handler
    handler.onPacketSizeChange = function (token) {
      if (token.newValue >= MIN_PACKET_SIZE && token.newValue <= MAX_PACKET_SIZE) {
        return onPacketSizeChange.call(this, token)
      }
      fail(new Error(`Server sent an invalid packet size: ${token.newValue} (must be between ${MIN_PACKET_SIZE} and ${MAX_PACKET_SIZE})`))
    }

    return parser
  }
}

const enabled = isTedious19()

if (enabled) guardVariants()

/**
 * Adds the checks to a tedious connection that has not connected yet.
 *
 * @param {tds.Connection} connection
 */
module.exports = function guardConnection (connection) {
  if (!enabled) return
  guardedOptions.add(connection.config.options)
  guardLogin(connection)
  guardResponses(connection)
}
