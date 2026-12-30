'use strict'

const { inspect, types } = require('node:util')
const tds = require('tedious')

// tedious 19 trusts some of what a server sends before it checks it. tedious 20 has the fixes, but
// needs Node 22 and there is no fixed 19.x, so the same checks are made here for tedious 19:
//
// - GHSA-wj7m-ffj3-574h: logs in without encryption if the server declines it (fixed in 20.3.7)
// - GHSA-2mw9-3rwf-qwcg: hangs on an invalid packet size (fixed in 20.4.1)
//
// Remove this file when tedious 19 is no longer supported.

// the packet sizes the TDS protocol allows
const MIN_PACKET_SIZE = 512
const MAX_PACKET_SIZE = 32767

function isTedious19 () {
  try {
    return require('tedious/package.json').version.startsWith('19.')
  } catch {
    // every 19.x lets its package.json be read, so this is a later version
    return false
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

/**
 * Gives an error for anything a listener can throw. A stream gives no 'error' event for a falsy
 * value, and a value such as a symbol cannot be the message of an error.
 */
function toError (thrown) {
  // an error from another realm, such as a vm context, is not an instance of this Error
  if (thrown instanceof Error || types.isNativeError(thrown)) return thrown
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

/**
 * Adds the checks to a tedious connection that has not connected yet.
 *
 * @param {tds.Connection} connection
 */
module.exports = function guardConnection (connection) {
  if (!enabled) return
  guardLogin(connection)
  guardResponses(connection)
}
