'use strict'

/* globals describe, it, before, after, afterEach */

const { join } = require('node:path')
const sql = require('../../msnodesqlv8')

const TESTS = require('../common/tests.js')(sql, 'msnodesqlv8')
const TIMES = require('../common/times.js')(sql, 'msnodesqlv8')
const versionHelper = require('../common/versionhelper')
const { readFileSync } = require('node:fs')

const [major, minor, patch] = require('msnodesqlv8/package.json').version.split('.').map(Number)

// before 5.1.9 msnodesqlv8 reads the next result's metadata after SQLMoreResults has failed, and
// that call replaces an error that follows an earlier result in the batch with one of its own
const reportsErrorsAfterAResult = major > 5 || (major === 5 && (minor > 1 || (minor === 1 && patch >= 9)))

// msnodesqlv8 cancels a running query from 5.6; before that it only cancels one that is paused
// or polling, and lets any other run to the end
const cancelsRunningQueries = major > 5 || (major === 5 && minor >= 6)

// from 3.0 msnodesqlv8 binds a bulk column by the type of the column it loads into, and has no
// binding for xml, sql_variant or the spatial types, which it refuses as an invalid parameter
const itBulkLoadsAnyColumnType = major < 3 ? it : (title, fn) => it.skip(`${title} (not supported by msnodesqlv8 3 and later)`, fn)

// before 6 msnodesqlv8 hands over a float, real or decimal as text with six decimal places
const itReadsNumbersAtFullPrecision = major >= 6 ? it : (title, fn) => it.skip(`${title} (msnodesqlv8 before 6 rounds to six decimal places)`, fn)

const config = function () {
  const cfg = JSON.parse(readFileSync(join(__dirname, '../.mssql.json')))
  cfg.driver = 'msnodesqlv8'
  return cfg
}

let connection1 = null
let connection2 = null

describe('msnodesqlv8', function () {
  before(done => {
    try {
      sql.connect(config())
        .then(() => {
          return new sql.Request().query(readFileSync(join(__dirname, '../cleanup.sql'), 'utf8'))
        })
        .then(() => {
          return new sql.Request().query(readFileSync(join(__dirname, '../prepare.sql'), 'utf8'))
        })
        .catch(done)
        .then(() => sql.close())
        .then(() => done())
    } catch (e) {
      done(e)
    }
  })
  afterEach(() => sql.valueHandler.clear())

  describe('basic test suite', function () {
    before(function (done) {
      const cfg = config()
      sql.connect(cfg, done)
    })

    it('config validation', done => TESTS['config validation'](done))
    it('value handler', done => TESTS['value handler'](done))
    it('value handler for IntN types uses correct type', done => TESTS['value handler for IntN types uses correct type'](done))
    it('value handler is given null for a NULL value', done => TESTS['value handler is given null for a NULL value'](done))
    for (const mode of ['promise', 'callback', 'arrayRowMode', 'execute', 'stream', 'readable']) {
      it(`value handler that throws (${mode})`, done => TESTS['value handler that throws'](config(), mode, done))
    }
    it('bigint inputs', done => TESTS['bigint inputs'](done))
    it('stored procedure (exec)', done => TESTS['stored procedure']('execute', done))
    it('stored procedure (batch)', done => TESTS['stored procedure']('batch', done))
    it('user defined types', done => TESTS['user defined types'](done))
    it('binary data', done => TESTS['binary data'](done))
    it('variant data', done => TESTS['variant data'](done))
    it('variant column type and value handler', done => TESTS['variant column type and value handler'](done))
    it('table with a variant column', done => TESTS['table with a variant column'](done))
    it('stored procedure with one empty recordset', done => TESTS['stored procedure with one empty recordset'](done))
    it('stored procedure with duplicate output column names', done => TESTS['stored procedure with duplicate output column names'](done))
    it('stored procedure with input/output column', done => TESTS['stored procedure with input/output column'](done))
    it('stored procedure with an output initial value declared in any order', done => TESTS['stored procedure with an output initial value declared in any order'](done))
    it('empty query', done => TESTS['empty query'](done))
    it('query with no recordset', done => TESTS['query with no recordset'](done))
    it('query with one recordset', done => TESTS['query with one recordset'](done))
    it('query with multiple recordsets', done => TESTS['query with multiple recordsets'](done))
    it('rejects parameter names that escape the identifier', done => TESTS['rejects parameter names that escape the identifier'](done))
    it('accepts parameter names that produce working SQL (query)', done => TESTS['accepts parameter names that produce working SQL']('query', done))
    it('accepts parameter names that produce working SQL (batch)', done => TESTS['accepts parameter names that produce working SQL']('batch', done))
    it('prepared statement rejects a declaration it cannot build', done => TESTS['prepared statement rejects a declaration it cannot build'](done))
    it('prepared statement rejects parameter names that escape the identifier', done => TESTS['prepared statement rejects parameter names that escape the identifier'](done))
    it('rejects an unsafe type size without throwing on its own tick', done => TESTS['rejects an unsafe type size without throwing on its own tick'](done))
    it.skip('bulk load releases the connection when the driver rejects its options (not supported by msnodesqlv8)', done => TESTS['bulk load releases the connection when the driver rejects its options']('bulk_table_order', done))
    it('bulk load rejects an unsafe ordering key', done => TESTS['bulk load rejects an unsafe ordering key']('bulk_table_order', done))
    it('bulk load accepts a quoted ordering key', done => TESTS['bulk load accepts a quoted ordering key']('bulk_table_order', done))
    it('rejects a stored procedure name that escapes the exec', done => TESTS['rejects a stored procedure name that escapes the exec'](done))
    it('accepts a qualified stored procedure name', done => TESTS['accepts a qualified stored procedure name'](done))
    it('rejects an unsafe type size in a non-batch query', done => TESTS['rejects an unsafe type size in a non-batch query'](done))
    it('rejects an unsafe type size on an output parameter', done => TESTS['rejects an unsafe type size on an output parameter'](done))
    it('rejects an unsafe type size in a stored procedure call', done => TESTS['rejects an unsafe type size in a stored procedure call'](done))
    it('bulk load rejects unsafe column size metadata', done => TESTS['bulk load rejects unsafe column size metadata']('bulk_table_size', done))
    it('rejects a table-valued parameter type name that escapes the declaration', done => TESTS['rejects a table-valued parameter type name that escapes the declaration'](done))
    it.skip('leaves no listeners on the connection when a request is abandoned (not supported by msnodesqlv8)', done => TESTS['leaves no listeners on the connection when a request is abandoned'](done))
    it('does not keep a connection when a parameter value cannot be converted (query)', done => TESTS['does not keep a connection when a parameter value cannot be converted']('query', done))
    it('does not keep a connection when a parameter value cannot be converted (batch)', done => TESTS['does not keep a connection when a parameter value cannot be converted']('batch', done))
    it('does not keep a connection when a parameter value cannot be converted (execute)', done => TESTS['does not keep a connection when a parameter value cannot be converted']('execute', done))
    it('does not keep a connection when converting a parameter value throws something other than an Error', done => TESTS['does not keep a connection when converting a parameter value throws something other than an Error'](done))
    it('does not hold up a transaction when a parameter value cannot be converted', done => TESTS['does not hold up a transaction when a parameter value cannot be converted'](done))
    it('does not hold up a prepared statement when a parameter value cannot be converted', done => TESTS['does not hold up a prepared statement when a parameter value cannot be converted'](done))
    it('query with input parameters', done => TESTS['query with input parameters']('query', done))
    it('query with input parameters (batch)', done => TESTS['query with input parameters']('batch', done))
    it('query with output parameters', done => TESTS['query with output parameters']('query', done))
    it('query with output parameters (batch)', done => TESTS['query with output parameters']('batch', done))
    it('query with output parameters in array row mode and streams', done => TESTS['query with output parameters in array row mode and streams']('query', done))
    it('query with output parameters in array row mode and streams (batch)', done => TESTS['query with output parameters in array row mode and streams']('batch', done))
    it('query with output parameters and a command that ends before they are selected', done => TESTS['query with output parameters and a command that ends before they are selected']('query', done))
    it('query with output parameters and a command that ends before they are selected (batch)', done => TESTS['query with output parameters and a command that ends before they are selected']('batch', done))
    it('query with output parameters and a result with a ___return___ column', done => TESTS['query with output parameters and a result with a ___return___ column']('query', done))
    it('query with output parameters and a result with a ___return___ column (batch)', done => TESTS['query with output parameters and a result with a ___return___ column']('batch', done))
    it('query with output parameters and a comment at the end of the command', done => TESTS['query with output parameters and a comment at the end of the command']('query', done))
    it('query with output parameters and a comment at the end of the command (batch)', done => TESTS['query with output parameters and a comment at the end of the command']('batch', done))
    it('query with duplicate parameters throws', done => TESTS['query with duplicate parameters throws'](done))
    it('query parameters can be replaced', done => TESTS['query parameters can be replaced'](done))
    it('parameters with length as max', done => TESTS['parameters with length as max'](done))
    it('output parameters with a falsy initial value', done => TESTS['output parameters with a falsy initial value'](done))
    it('query with error', done => TESTS['query with error'](done))
    it('query with an error that does not end the batch', done => TESTS['query with an error that does not end the batch'](done))
    it('query with a constraint violation', done => TESTS['query with a constraint violation'](reportsErrorsAfterAResult, done))
    it('query with multiple errors (not supported by msnodesqlv8)', done => TESTS['query with multiple errors'](done))
    it.skip('query with raiseerror (not supported by msnodesqlv8)', done => TESTS['query with raiseerror'](done))
    it('query with toReadableStream', done => TESTS['query with toReadableStream'](done))
    it('query with pipe', done => TESTS['query with pipe'](done))
    it('query with pipe and back pressure', (done) => TESTS['query with pipe and back pressure'](done))
    it('query with pipe and back pressure across partial row batches', done => TESTS['query with pipe and back pressure across partial row batches'](done))
    it('query with pipe and an error that ends the batch', done => TESTS['query with pipe and an error'](true, done))
    it('query with pipe and an error that does not end the batch', done => TESTS['query with pipe and an error'](false, done))
    it('query with toReadableStream and a failing destination', done => TESTS['query with toReadableStream and a failing destination'](done))
    it('query with pipe and a failing destination', done => TESTS['query with pipe and a failing destination'](done))
    it('query with pipe into a destination that is already destroyed', done => TESTS['query with pipe into a destination that is already destroyed'](done))
    it('query with duplicate output column names', done => TESTS['query with duplicate output column names'](done))
    for (const method of ['query', 'batch', 'execute']) {
      it(`duplicate output column names with NULL values (${method})`, done => TESTS['duplicate output column names with NULL values'](method, done))
    }
    it('batch', done => TESTS.batch(done))
    it('batch (stream)', done => TESTS.batch(done, true))
    it('batch with output parameters and sql error', done => TESTS['batch with output parameters and sql error'](done))
    it('create procedure batch', done => TESTS['create procedure batch'](done))
    it('prepared statement', done => TESTS['prepared statement'](done))
    it('prepared statement that fails to prepare throws', done => TESTS['prepared statement that fails to prepare throws'](done))
    it('prepared statement with duplicate parameters throws', done => TESTS['prepared statement with duplicate parameters throws'](done))
    it('prepared statement parameters can be replaced', done => TESTS['prepared statement parameters can be replaced'](done))
    it('prepared statement with affected rows', done => TESTS['prepared statement with affected rows'](done))
    it('prepared statement in transaction', done => TESTS['prepared statement in transaction'](done))
    it.skip('prepared statement in a transaction the server rolls back, which then begins again (not supported by msnodesqlv8)', done => TESTS['prepared statement in a transaction the server rolls back, which then begins again'](config(), done))
    it.skip('prepared statement in a transaction the server rolls back (not supported by msnodesqlv8)', done => TESTS['prepared statement in a transaction the server rolls back'](config(), done))
    it('prepared statement with duplicate output column names', done => TESTS['prepared statement with duplicate output column names'](done))
    it('prepared statement with streaming and no callback', done => TESTS['prepared statement with streaming and no callback'](done))
    it('prepared statement uses its own stream and arrayRowMode settings', done => TESTS['prepared statement uses its own stream and arrayRowMode settings'](done))
    for (const failure of ['session killed', 'unknown handle']) {
      for (const onTransaction of [false, true]) {
        it(`unprepare gives the connection back when it fails (${failure}, ${onTransaction ? 'transaction' : 'pool'})`, done => TESTS['unprepare gives the connection back when it fails'](config(), failure, onTransaction, done))
      }
    }
    it('transaction with rollback', done => TESTS['transaction with rollback'](done))
    it('transaction with commit', done => TESTS['transaction with commit'](done))
    it('commit rejects when the server has already ended the transaction', done => TESTS['commit or rollback rejects when the server has already ended the transaction']('commit', done))
    it('rollback rejects when the server has already ended the transaction', done => TESTS['commit or rollback rejects when the server has already ended the transaction']('rollback', done))
    it.skip('abort reason when a prepared statement has the server roll the transaction back (not supported by msnodesqlv8)', done => TESTS['abort reason when a prepared statement has the server roll the transaction back'](config(), done))
    it('rollback while a request is in progress reports a rollback error', done => TESTS['rollback while a request is in progress reports a rollback error'](done))
    it('transaction throws on bad isolation level', done => TESTS['transaction throws on bad isolation level'](done))
    it('transaction rejects isolation levels that sql.ISOLATION_LEVEL does not have', done => TESTS['transaction rejects isolation levels that sql.ISOLATION_LEVEL does not have'](config(), done))
    it('transaction accepts good isolation levels', done => TESTS['transaction accepts good isolation levels'](done))
    it('transaction uses default isolation level', done => TESTS['transaction uses default isolation level'](done))
    it.skip('transaction with error (XACT_ABORT set to ON) (not supported by msnodesqlv8)', done => TESTS['transaction with error'](done))
    it('transaction with synchronous error', done => TESTS['transaction with synchronous error'](done))
    it('gives the connection back when a transaction fails to begin', done => TESTS['gives the connection back when a transaction fails to begin'](config(), done))
    it.skip('closes the connection when the request to begin a transaction times out (msnodesqlv8 timeouts are whole seconds)', done => TESTS['closes the connection when the request to begin a transaction times out'](config(), done))
    for (const method of ['commit', 'rollback']) {
      it(`discards the connection after a failed ${method}`, () => TESTS['discards the connection after a failed transaction request'](method, config()))
    }
    it('cancel request', done => TESTS['cancel request'](done))
    it('cancel a running request', done => TESTS['cancel a running request'](cancelsRunningQueries, done))
    it('allows repeat calls to connect', done => TESTS['repeat calls to connect resolve'](config(), done))
    it('calls to close during connection throw', done => TESTS['calls to close during connection throw'](config(), done))
    it('calls to close during connection call back exactly once', done => TESTS['calls to close during connection call back exactly once'](config(), done))
    it('calls to connect during close throw', done => TESTS['calls to connect during close throw'](config(), done))
    it('connect during close while a prepared statement holds a connection', done => TESTS['connect during close while a prepared statement holds a connection'](config(), done))
    it('calls to begin or prepare while the pool is not connected reject with ECONNCLOSED', done => TESTS['calls to begin or prepare while the pool is not connected reject with ECONNCLOSED'](config(), done))
    for (const transactionEnd of [null, 'commit', 'rollback']) {
      for (const callback of [false, true]) {
        it(`unprepare while pool is closing (${transactionEnd || 'pool'}, ${callback ? 'callback' : 'promise'})`, done => TESTS['unprepare while pool is closing'](config(), transactionEnd, callback, done))
      }
    }
    for (const transactionEnd of ['commit', 'rollback']) {
      it(`${transactionEnd} transaction while pool is closing`, done => TESTS['finish transaction while pool is closing'](config(), transactionEnd, done))
    }
    it('connection healthy works', done => TESTS['connection healthy works'](config(), done))
    it('healthy connection goes bad', done => TESTS['healthy connection goes bad'](config(), done))
    it('request timeout', done => TESTS['request timeout'](done))
    it('BigInt parameters', done => TESTS['BigInt parameters'](done))
    it('BigInt casted types', done => TESTS['BigInt casted types'](done))
    it('identity columns', done => TESTS['identity columns'](done))
    itReadsNumbersAtFullPrecision('numbers read at full precision', done => TESTS['numbers read at full precision'](done))
    it('per-request timeout overrides pool default', done => TESTS['per-request timeout overrides pool default'](done))
    it('per-request timeout does not affect other requests', done => TESTS['per-request timeout does not affect other requests'](done))
    it('per-request timeout in transaction', done => TESTS['per-request timeout in transaction'](done))
    it('transaction timeout on a request made with new Request(transaction)', done => TESTS['transaction timeout on what is made from the transaction']('request', done))
    it('transaction timeout on a prepared statement made with new PreparedStatement(transaction)', done => TESTS['transaction timeout on what is made from the transaction']('prepared statement', done))
    it('per-request timeout on stored procedure', done => TESTS['per-request timeout on stored procedure'](done))
    it('per-request timeout on prepared statement', done => TESTS['per-request timeout on prepared statement'](done))
    it('dataLength type correction', done => TESTS['dataLength type correction'](done))
    it.skip('type validation (not supported by msnodesqlv8)', done => TESTS['type validation']('query', done))
    it.skip('type validation (batch) (not supported by msnodesqlv8)', done => TESTS['type validation']('batch', done))
    it('chunked xml support', done => TESTS['chunked xml support'](done))

    after(() => sql.close())
  })

  describe('global connection', () => {
    it('repeat calls to connect resolve in order', done => TESTS['repeat calls to connect resolve in order'](sql.connect.bind(sql, config()), done))
    it('sql.close() during connect keeps the pool global', done => TESTS['sql.close() during connect keeps the pool global'](config(), done))
    it('closing an old global pool leaves its replacement global', done => TESTS['closing an old global pool leaves its replacement global'](config(), done))
    it('sql.off() of the last handler leaves sql.connect() working', done => TESTS['sql.off() of the last handler leaves sql.connect() working'](config(), done))
    afterEach(done => sql.close(done))
  })

  describe('json support (requires SQL Server 2016 or newer)', () => {
    before(function (done) {
      const cfg = config()
      cfg.parseJSON = true
      sql.connect(cfg)
        .then(() => versionHelper.isSQLServer2016OrNewer(sql)).then(isSQLServer2016OrNewer => {
          if (!isSQLServer2016OrNewer) {
            this.skip()
          }
          done()
        }).catch(done)
    })

    it('parser', done => TESTS['json parser'](done))
    it('empty json', done => TESTS['empty json'](done))
    it('chunked json support', done => TESTS['chunked json support'](done))

    after(done => sql.close(done))
  })

  describe('bulk load', function () {
    before(function (done) {
      sql.connect(config(), function (err) {
        if (err) return done(err)

        const req = new sql.Request()
        req.query('delete from bulk_table', done)
      })
    })

    it('bulk load (table)', done => TESTS['bulk load']('bulk_table', done))
    it('bulk load with varchar-max field (table)', done => TESTS['bulk load with varchar-max field']('bulk_table2', done))
    it('bulk load (temporary table)', done => TESTS['bulk load']('#anohter_bulk_table', done))
    it('bulk converts dates', done => TESTS['bulk converts dates'](done))
    it('bulk load rejects unsafe column names without leaking a connection', done => TESTS['bulk load rejects unsafe column names without leaking a connection']('bulk_table_unsafe', done))
    it('bulk load releases the connection when a column name changes after the check', done => TESTS['bulk load releases the connection when a column name changes after the check']('bulk_table_mutated', done))
    it('bulk load releases the connection when the table lookup fails', done => TESTS['bulk load releases the connection when the table lookup fails']('bulk_table_lookup', done))
    it('bulk load into an existing table rejects an unsafe column name', done => TESTS['bulk load into an existing table rejects an unsafe column name']('bulk_table', done))
    it.skip('bulk insert of a value that is not a string into a string column throws (table) (not supported by msnodesqlv8)', done => TESTS['bulk insert of a value that is not a string into a string column throws']('bulk_table3', done))
    it('bulk insert with length option as string other than max throws (table)', done => TESTS['bulk insert with length option as string other than max throws']('bulk_table4', done))
    it('bulk insert with length as max (table)', done => TESTS['bulk insert with length as max']('bulk_table5', done))
    it('bulk load with columns declared without a length', done => TESTS['bulk load with columns declared without a length']('bulk_table_unsized', done))
    itBulkLoadsAnyColumnType('bulk load of an Xml column into an existing xml column', done => TESTS['bulk load of an Xml column into an existing xml column']('bulk_table_xml', done))
    it('bulk load of columns without a length into existing sized columns', done => TESTS['bulk load of columns without a length into existing sized columns']('bulk_table_sized', done))
    itBulkLoadsAnyColumnType('bulk load of a column without a length into an existing sql_variant column', done => TESTS['bulk load of a column without a length into an existing sql_variant column']('bulk_table_variant', done))
    itBulkLoadsAnyColumnType('bulk load of spatial columns into existing geography and geometry columns', done => TESTS['bulk load of spatial columns into existing geography and geometry columns']('bulk_table_spatial', done))
    it('bulk load of a UDT column into an existing hierarchyid column', done => TESTS['bulk load of a UDT column into an existing hierarchyid column']('bulk_table_hierarchy', done))

    after(done => sql.close(done))
  })

  describe('msnodesqlv8 dates and times', function () {
    before(function (done) {
      sql.connect(config(), done)
    })

    it('time', done => TIMES.time(true, done))
    it('time as parameter', done => TIMES['time as parameter'](true, done))
    it('date', done => TIMES.date(true, done))
    it('date as parameter', done => TIMES['date as parameter'](true, done))
    it('datetime', done => TIMES.datetime(true, done))
    it('datetime as parameter', done => TIMES['datetime as parameter'](true, done))
    it('datetime2', done => TIMES.datetime2(true, done))
    it('datetime2 as parameter', done => TIMES['datetime2 as parameter'](true, done))
    it('datetimeoffset', done => TIMES.datetimeoffset(true, done))// https://github.com/WindowsAzure/node-sqlserver/issues/160
    it('datetimeoffset as parameter', done => TIMES['datetimeoffset as parameter'](true, done)) // https://github.com/WindowsAzure/node-sqlserver/issues/160
    it('smalldatetime', done => TIMES.smalldatetime(true, done))
    it('smalldatetime as parameter', done => TIMES['smalldatetime as parameter'](true, done))

    after(() => sql.close())
  })

  describe('msnodesqlv8 multiple connections test suite', function () {
    before(function (done) {
      global.SPIDS = {}
      connection1 = new sql.ConnectionPool(config(), () => {
        connection2 = new sql.ConnectionPool(config(), () => sql.connect(config(), done))
      })
    })

    it('connection 1', done => TESTS['connection 1'](done, connection1))
    it('connection 2', done => TESTS['connection 2'](done, connection2))
    it('global connection', done => TESTS['global connection'](done))

    after(function () {
      connection1.close()
      connection2.close()
      sql.close()
    })
  })

  describe('msnodesqlv8 connection errors', function () {
    it('login failed', done => TESTS['login failed'](done, /Login failed for user '(.*)'\./))
    it.skip('timeout (not supported by msnodesqlv8)', done => TESTS.timeout.call(this, done, /1000ms/))
    it.skip('network error (not supported by msnodesqlv8)', done => TESTS['network error'](done))
  })

  describe('msnodesqlv8 connection pooling', function () {
    before(done => {
      connection1 = new sql.ConnectionPool(config(), function () {
        const cfg = config()
        cfg.pool = { max: 1 }
        connection2 = new sql.ConnectionPool(cfg, done)
      })
    })

    it('max 10', done => TESTS['max 10'](done, connection1))
    it('max 1', done => TESTS['max 1'](done, connection2))
    it.skip('interruption (not supported by msnodesqlv8)', done => TESTS.interruption(done, connection1, connection2))

    after(function () {
      connection1.close()
      connection2.close()
    })
  })

  describe('msnodesqlv8 stress', function () {
    before((done) => {
      const cfg = config()
      cfg.options.abortTransactionOnError = true
      // cfg.requestTimeout = 60000
      sql.connect(cfg, done)
    })

    it.skip('concurrent connections', done => TESTS['concurrent connections'](done))
    it.skip('concurrent requests', done => TESTS['concurrent requests'](done))
    it('streaming off', done => TESTS['streaming off'](done))
    it('streaming on', done => TESTS['streaming on'](done))
    it('streaming pause', done => TESTS['streaming pause'](done))
    it('streaming resume', done => TESTS['streaming resume'](done))
    it('streaming rowsaffected', done => TESTS['streaming rowsaffected'](done))
    it('streaming rowsaffected in stored procedure', done => TESTS['streaming rowsaffected in stored procedure'](done))
    it('streaming trailing rows', done => TESTS['streaming trailing rows'](done))
    it('streaming with duplicate output column names', done => TESTS['streaming with duplicate output column names'](done))
    it('streaming an error that ends the batch', done => TESTS['streaming an error that ends the batch'](done))
    it('streaming a request timeout', done => TESTS['streaming a request timeout'](done))
    it('a cancelled stream emits done event', done => TESTS['a cancelled stream emits done event'](done))
    it('a cancelled paused stream emits done event', done => TESTS['a cancelled paused stream emits done event'](done))
    it('pausing and resuming a stream once it has completed', done => TESTS['pausing and resuming a stream once it is over']('completed', done))
    it('pausing and resuming a stream once an error has ended it', done => TESTS['pausing and resuming a stream once it is over']('failed', done))
    it('pausing and resuming a stream once it has been cancelled', done => TESTS['pausing and resuming a stream once it is over']('cancelled', done))
    it('cancelling a stream and then pausing it', done => TESTS['cancelling a stream and then pausing it'](10, cancelsRunningQueries, done))
    it('cancelling a stream and then pausing it a few rows later', done => TESTS['cancelling a stream and then pausing it'](20, cancelsRunningQueries, done))
    it('cancelling a stream held back while its query moves on to its first result set', done => TESTS['cancelling a stream held back while its query moves on to its first result set'](done))
    it('resuming a stream held back while its query executes', done => TESTS['resuming a stream held back while its query executes'](false, done))
    it('resuming a stream held back while its failing query executes', done => TESTS['resuming a stream held back while its query executes'](true, done))
    it('cancelling a stream held back while its query executes', done => TESTS['cancelling a stream held back while its query executes'](done))
    it('cancelling a request twice as soon as it is sent', done => TESTS['cancelling a request twice as soon as it is sent'](false, cancelsRunningQueries, done))
    it('cancelling a paused stream twice as soon as it is sent', done => TESTS['cancelling a request twice as soon as it is sent'](true, true, done))

    after(done => sql.close(done))
  })

  describe('tvp', function () {
    before((done) => {
      sql.connect(config(), done)
    })

    it('new Table', done => TESTS['new Table'](done))
    it('new Table with string columns without a length', done => TESTS['new Table with string columns without a length'](done))
    it('Recordset.toTable()', done => TESTS['Recordset.toTable()'](done))
    it('Recordset.toTable() from existing', done => TESTS['Recordset.toTable() from existing'](done))

    after(() => sql.close())
  })

  describe('config().driver tests', function () {
    it('cfg.driver is undefined', done => {
      const cfg = config()
      cfg.driver = undefined
      sql.connect(cfg, done)
    })

    // Specifically for Windows
    it('cfg.driver is SQL Server Native Client 11.0', done => {
      const cfg = config()
      cfg.driver = 'SQL Server Native Client 11.0'
      sql.connect(cfg, done)
    })

    it('cfg.driver is invalid', done => {
      const cfg = config()
      cfg.driver = 'aaTESTING1234'

      sql.connect(cfg, function (err) {
        if (err) {
          // Specifically for Windows
          if (err.message === '[Microsoft][ODBC Driver Manager] Data source name not found and no default driver specified') {
            return done()
          }

          return done(new Error('Incorrect error message shown'))
        }

        return done(new Error('No error message shown'))
      })
    })

    afterEach(() => sql.close())
  })

  after('cleanup', done =>
    sql.connect(config(), function (err) {
      if (err) return done(err)

      const req = new sql.Request()
      req.query(readFileSync(join(__dirname, '../cleanup.sql'), 'utf8'), function (err) {
        if (err) return done(err)

        sql.close(done)
      })
    })
  )
})
