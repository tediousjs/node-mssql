'use strict'

const tds = require('tedious')

// tedious 19 trusts some of what a server sends before it checks it. tedious 20 has the fixes, but
// needs Node 22 and there is no fixed 19.x, so the same checks are made here for tedious 19:
//
// - GHSA-wj7m-ffj3-574h: logs in without encryption if the server declines it (fixed in 20.3.7)
//
// Remove this file when tedious 19 is no longer supported.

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

const enabled = isTedious19()

/**
 * Adds the checks to a tedious connection that has not connected yet.
 *
 * @param {tds.Connection} connection
 */
module.exports = function guardConnection (connection) {
  if (!enabled) return
  guardLogin(connection)
}
