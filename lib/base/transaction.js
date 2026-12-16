'use strict'

const debug = require('debug')('mssql:base')
const { EventEmitter } = require('node:events')
const { IDS, getPoolId } = require('../utils')
const globalConnection = require('../global-connection')
const { ConnectionError, TransactionError } = require('../error')
const shared = require('../shared')
const ISOLATION_LEVEL = require('../isolationlevel')
const { CHANNELS, publish } = require('../diagnostics')

const ISOLATION_LEVEL_NAMES = Object.fromEntries(
  Object.entries(ISOLATION_LEVEL).map(([name, value]) => [value, name])
)

// a level is valid only if it is one of the values of `sql.ISOLATION_LEVEL`. 0 is not one of them,
// though tedious reads 0 as "keep the level of the session", which on a pooled connection is the
// level of whatever transaction last used it
const isIsolationLevel = level => Object.values(ISOLATION_LEVEL).includes(level)

/**
 * Class Transaction.
 *
 * @property {Number} isolationLevel Controls the locking and row versioning behavior of TSQL statements issued by a connection. One of `ISOLATION_LEVEL`. READ_COMMITTED by default.
 * @property {String} name Transaction name. Empty string by default.
 *
 * @fires Transaction#begin
 * @fires Transaction#commit
 * @fires Transaction#rollback
 */

class Transaction extends EventEmitter {
  /**
   * Create new Transaction.
   *
   * @param {Connection} [parent] If omitted, global connection is used instead.
   * @param {{ requestTimeout?: number }} [overrides]
   */

  constructor (parent, overrides = {}) {
    super()

    IDS.add(this, 'Transaction')
    debug('transaction(%d): created', IDS.get(this))

    this.parent = parent || globalConnection.pool
    // read from the class that was constructed, so that a default set on `sql.Transaction`
    // (a driver's subclass) or on a subclass of it is used
    this.isolationLevel = this.constructor.defaultIsolationLevel
    this.name = ''
    this.overrides = {}
    if (Number.isFinite(overrides?.requestTimeout) && overrides.requestTimeout >= 0) {
      this.overrides.requestTimeout = overrides.requestTimeout
    }
  }

  get config () {
    return this.parent ? this.parent.config : {}
  }

  get connected () {
    return this.parent ? this.parent.connected : false
  }

  /**
   * Acquire connection from connection pool.
   *
   * @param {Request} request Request.
   * @param {ConnectionPool~acquireCallback} [callback] A callback which is called after connection has established, or an error has occurred. If omited, method returns Promise.
   * @return {Transaction|Promise}
   */

  acquire (request, callback) {
    // while begin, commit or rollback runs, only its own request can have the connection. This
    // is checked first, so that the error does not depend on whether begin has its connection yet
    if (this._operation && this._operation.request !== request) {
      setImmediate(callback, new TransactionError("Can't acquire connection for the request. There is another request in progress.", 'EREQINPROG'))
      return this
    }

    if (!this._acquiredConnection) {
      setImmediate(callback, new TransactionError('Transaction has not begun. Call begin() first.', 'ENOTBEGUN'))
      return this
    }

    if (this._activeRequest) {
      setImmediate(callback, new TransactionError("Can't acquire connection for the request. There is another request in progress.", 'EREQINPROG'))
      return this
    }

    this._activeRequest = request
    setImmediate(callback, null, this._acquiredConnection, this._acquiredConfig)
    return this
  }

  _detachConnection () {
    const connection = this._acquiredConnection
    this._acquiredConnection = null
    this._acquiredConfig = null
    return connection
  }

  _finish (err, callback, discard = !!err) {
    const connection = this._detachConnection()
    // A request to begin, commit or roll back can fail after the server has run it (a timeout,
    // for one), or before it reaches the server, so the state of the transaction on the
    // connection is not known. The pool closes a connection marked as failed when it is given
    // back, rather than lend it out with a transaction that nobody will end.
    if (discard) connection.hasError = true
    const release = () => {
      this.parent.release(connection)
      callback(err ? new TransactionError(err) : err)
    }

    // Let tedious unwind close() and keep exceptions from the caller out of begin's try/catch.
    if (err) return setImmediate(release)
    release()
  }

  /**
   * Release connection back to the pool.
   *
   * @param {Connection} connection Previously acquired connection.
   * @return {Transaction}
   */

  release (connection) {
    if (connection === this._acquiredConnection) {
      this._activeRequest = null
    }

    return this
  }

  /**
   * Begin a transaction.
   *
   * @param {Number} [isolationLevel] Controls the locking and row versioning behavior of TSQL statements issued by a connection. One of `ISOLATION_LEVEL`. If undefined or null, the isolationLevel property is used.
   * @param {basicCallback} [callback] A callback which is called after transaction has began, or an error has occurred. If omited, method returns Promise.
   * @return {Transaction|Promise}
   */

  begin (isolationLevel, callback) {
    if (isolationLevel instanceof Function) {
      callback = isolationLevel
      isolationLevel = undefined
    }

    if (typeof callback === 'function') {
      this._begin(isolationLevel, err => {
        if (!err) {
          publish(CHANNELS.TRANSACTION_BEGIN, () => ({
            transactionId: IDS.get(this),
            isolationLevel: this.isolationLevel,
            isolationLevelName: ISOLATION_LEVEL_NAMES[this.isolationLevel],
            poolId: getPoolId(this)
          }))
          this.emit('begin')
        }
        callback(err)
      })
      return this
    }

    return new shared.Promise((resolve, reject) => {
      this._begin(isolationLevel, err => {
        if (err) return reject(err)
        publish(CHANNELS.TRANSACTION_BEGIN, () => ({
          transactionId: IDS.get(this),
          isolationLevel: this.isolationLevel,
          isolationLevelName: ISOLATION_LEVEL_NAMES[this.isolationLevel],
          poolId: getPoolId(this)
        }))
        this.emit('begin')
        resolve(this)
      })
    })
  }

  /**
   * @private
   * @param {Number} [isolationLevel]
   * @param {basicCallback} [callback]
   * @return {Transaction}
   */

  _begin (isolationLevel, callback) {
    if (this._acquiredConnection || this._operation) {
      return setImmediate(callback, new TransactionError('Transaction has already begun.', 'EALREADYBEGUN'))
    }

    this._aborted = false
    this._abortReason = null
    // undefined or null means that no level was given, and the isolationLevel property is used
    if (isolationLevel != null) {
      if (!isIsolationLevel(isolationLevel)) {
        throw new TransactionError('Invalid isolation level.', 'EARGS')
      }
      this.isolationLevel = isolationLevel
    }

    // the property can be set to anything, so it is checked here, before a driver borrows a
    // connection to begin the transaction on
    if (!isIsolationLevel(this.isolationLevel)) {
      return setImmediate(callback, new TransactionError('Invalid isolation level.', 'EARGS'))
    }

    if (!this.parent) {
      return setImmediate(callback, new TransactionError('No connection is specified for that transaction.', 'ENOCONN'))
    }

    if (!this.parent.connected) {
      return setImmediate(callback, new ConnectionError('Connection is closed.', 'ECONNCLOSED'))
    }

    this._operation = { method: 'begin' }
    this._beginTransaction(err => {
      this._operation = null
      callback(err)
    })
  }

  /**
   * Commit a transaction.
   *
   * @param {basicCallback} [callback] A callback which is called after transaction has commited, or an error has occurred. If omited, method returns Promise.
   * @return {Transaction|Promise}
   */

  commit (callback) {
    if (typeof callback === 'function') {
      this._commit(err => {
        if (!err) {
          publish(CHANNELS.TRANSACTION_COMMIT, () => ({
            transactionId: IDS.get(this)
          }))
          this.emit('commit')
        }
        callback(err)
      })
      return this
    }

    return new shared.Promise((resolve, reject) => {
      this._commit(err => {
        if (err) return reject(err)
        publish(CHANNELS.TRANSACTION_COMMIT, () => ({
          transactionId: IDS.get(this)
        }))
        this.emit('commit')
        resolve()
      })
    })
  }

  /**
   * Creates a TransactionError for an aborted transaction, preserving the
   * original abort reason (if any) as `originalError`.
   *
   * @private
   * @return {TransactionError}
   */

  _createAbortError () {
    const err = new TransactionError('Transaction has been aborted.', 'EABORT')
    if (this._abortReason) {
      Object.defineProperty(err, 'originalError', { enumerable: true, value: this._abortReason })
    }
    return err
  }

  /**
   * @private
   * @param {basicCallback} [callback]
   * @return {Transaction}
   */

  _commit (callback) {
    setImmediate(() => this._end('commit', callback))
  }

  /**
   * Returns new request using this transaction.
   *
   * @param {{ requestTimeout?: number }} [config]
   * @return {Request}
   */

  request (config) {
    // the request takes the overrides of this transaction, unless the config gives its own
    return new shared.driver.Request(this, config)
  }

  /**
   * Rollback a transaction.
   *
   * @param {basicCallback} [callback] A callback which is called after transaction has rolled back, or an error has occurred. If omited, method returns Promise.
   * @return {Transaction|Promise}
   */

  rollback (callback) {
    if (typeof callback === 'function') {
      this._rollback(err => {
        if (!err) {
          publish(CHANNELS.TRANSACTION_ROLLBACK, () => ({
            transactionId: IDS.get(this),
            aborted: this._aborted
          }))
          this.emit('rollback', this._aborted)
        }
        callback(err)
      })
      return this
    }

    return new shared.Promise((resolve, reject) => {
      return this._rollback(err => {
        if (err) return reject(err)
        publish(CHANNELS.TRANSACTION_ROLLBACK, () => ({
          transactionId: IDS.get(this),
          aborted: this._aborted
        }))
        this.emit('rollback', this._aborted)
        resolve()
      })
    })
  }

  /**
   * @private
   * @param {basicCallback} [callback]
   * @return {Transaction}
   */

  _rollback (callback) {
    setImmediate(() => this._end('rollback', callback))
  }

  _end (method, callback) {
    if (this._aborted) {
      return callback(this._createAbortError())
    }

    // begin, commit or rollback is still running. This is checked first, so that the error does
    // not depend on whether begin has its connection yet
    if (this._operation) {
      return callback(new TransactionError(`Can't ${method} transaction. There is a request in progress.`, 'EREQINPROG'))
    }

    if (!this._acquiredConnection) {
      return callback(new TransactionError('Transaction has not begun. Call begin() first.', 'ENOTBEGUN'))
    }

    if (this._activeRequest) {
      return callback(new TransactionError(`Can't ${method} transaction. There is a request in progress.`, 'EREQINPROG'))
    }

    this._operation = { method }
    this._endTransaction(method, err => {
      this._operation = null
      this._finish(err, callback)
    })
  }
}

/**
 * Default isolation level used for any transactions that don't explicitly specify an isolation level.
 *
 * @type {number}
 */
Transaction.defaultIsolationLevel = ISOLATION_LEVEL.READ_COMMITTED

module.exports = Transaction
