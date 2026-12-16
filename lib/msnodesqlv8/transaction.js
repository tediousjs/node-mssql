'use strict'

const debug = require('debug')('mssql:msv8')
const BaseTransaction = require('../base/transaction')
const { IDS } = require('../utils')
const Request = require('./request')
const ISOLATION_LEVEL = require('../isolationlevel')
const TransactionError = require('../error/transaction-error')

const isolationLevelDeclaration = function (type) {
  switch (type) {
    case ISOLATION_LEVEL.READ_UNCOMMITTED: return 'READ UNCOMMITTED'
    case ISOLATION_LEVEL.READ_COMMITTED: return 'READ COMMITTED'
    case ISOLATION_LEVEL.REPEATABLE_READ: return 'REPEATABLE READ'
    case ISOLATION_LEVEL.SERIALIZABLE: return 'SERIALIZABLE'
    case ISOLATION_LEVEL.SNAPSHOT: return 'SNAPSHOT'
    default: throw new TransactionError('Invalid isolation level.', 'EARGS')
  }
}

// the request that begins, commits or rolls back a transaction. The transaction's overrides are
// for the requests made on it, so this one keeps the pool's request timeout.
const transactionRequest = function (transaction) {
  const req = new Request(transaction)
  transaction._operation.request = req
  req.overrides = {}
  req.stream = false
  return req
}

class Transaction extends BaseTransaction {
  _beginTransaction (callback) {
    setImmediate(() => {
      // built before a connection is borrowed, so that an invalid isolation level is reported
      // with nothing to give back
      let statement
      try {
        statement = `set transaction isolation level ${isolationLevelDeclaration(this.isolationLevel)};begin tran;`
      } catch (err) {
        return callback(err)
      }

      debug('transaction(%d): begin', IDS.get(this))

      this.parent.acquire(this, (err, connection, config) => {
        if (err) return callback(err)

        this._acquiredConnection = connection
        this._acquiredConfig = config

        const req = transactionRequest(this)
        req.query(statement, err => {
          if (err) {
            debug('transaction(%d): failed to begin', IDS.get(this), err)

            // the server may have begun the transaction even though the query failed (it can
            // time out after the server has run it), so the connection is discarded
            return this._finish(err, callback)
          }

          debug('transaction(%d): begun', IDS.get(this))

          callback(null)
        })
      })
    })
  }

  _endTransaction (method, callback) {
    debug('transaction(%d): %s', IDS.get(this), method)
    const req = transactionRequest(this)
    req._allowDuringClose = true
    req.query(method === 'commit' ? 'commit tran' : 'rollback tran', callback)
  }
}

module.exports = Transaction
