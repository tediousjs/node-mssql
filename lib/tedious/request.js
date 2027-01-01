'use strict'

const tds = require('tedious')
const debug = require('debug')('mssql:tedi')
const BaseRequest = require('../base/request')
const BaseTransaction = require('../base/transaction')
const RequestError = require('../error/request-error')
const { IDS, objectHasProperty, assertSafeColumnName, assertSafeTableName, assertSafeTypeName, assertSafeTypeSize, assertSafeProcedureName } = require('../utils')
const { TYPES, DECLARATIONS, declare, cast } = require('../datatypes')
const Table = require('../table')
const { PARSERS: UDT } = require('../udt')
const { valueHandler, valueHandlerError } = require('../shared')

const JSON_COLUMN_ID = 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B'
const XML_COLUMN_ID = 'XML_F52E2B61-18A1-11d1-B105-00805F49916B'
const MAX = 65535 // (1 << 16) - 1

const N_TYPES = {
  BitN: 0x68,
  DateTimeN: 0x6F,
  DecimalN: 0x6A,
  FloatN: 0x6D,
  IntN: 0x26,
  MoneyN: 0x6E,
  NumericN: 0x6C
}

// A bulk load needs a tedious type for every column: one of sql.TYPES, which maps to one, or a
// tedious type given directly. tedious calls the type's declaration() when it writes the
// statement, after a connection has been taken, and would throw for anything else, so anything
// else is refused first.
const getTediousBulkType = function (col) {
  const type = getTediousType(col.type)
  if (!type || typeof type.declaration !== 'function') {
    throw new Error(`Column '${col.name}' has a type that the tedious driver cannot bulk load.`)
  }
  return type
}

const getTediousType = function (type) {
  switch (type) {
    case TYPES.VarChar: return tds.TYPES.VarChar
    case TYPES.NVarChar: return tds.TYPES.NVarChar
    case TYPES.Text: return tds.TYPES.Text
    case TYPES.Int: return tds.TYPES.Int
    case TYPES.BigInt: return tds.TYPES.BigInt
    case TYPES.TinyInt: return tds.TYPES.TinyInt
    case TYPES.SmallInt: return tds.TYPES.SmallInt
    case TYPES.Bit: return tds.TYPES.Bit
    case TYPES.Float: return tds.TYPES.Float
    case TYPES.Decimal: return tds.TYPES.Decimal
    case TYPES.Numeric: return tds.TYPES.Numeric
    case TYPES.Real: return tds.TYPES.Real
    case TYPES.Money: return tds.TYPES.Money
    case TYPES.SmallMoney: return tds.TYPES.SmallMoney
    case TYPES.Time: return tds.TYPES.Time
    case TYPES.Date: return tds.TYPES.Date
    case TYPES.DateTime: return tds.TYPES.DateTime
    case TYPES.DateTime2: return tds.TYPES.DateTime2
    case TYPES.DateTimeOffset: return tds.TYPES.DateTimeOffset
    case TYPES.SmallDateTime: return tds.TYPES.SmallDateTime
    case TYPES.UniqueIdentifier: return tds.TYPES.UniqueIdentifier
    case TYPES.Xml: return tds.TYPES.NVarChar
    case TYPES.Char: return tds.TYPES.Char
    case TYPES.NChar: return tds.TYPES.NChar
    case TYPES.NText: return tds.TYPES.NVarChar
    case TYPES.Image: return tds.TYPES.Image
    case TYPES.Binary: return tds.TYPES.Binary
    case TYPES.VarBinary: return tds.TYPES.VarBinary
    case TYPES.UDT: case TYPES.Geography: case TYPES.Geometry: return tds.TYPES.UDT
    case TYPES.TVP: return tds.TYPES.TVP
    case TYPES.Variant: return tds.TYPES.Variant
    default: return type
  }
}

const getMssqlType = function (type, length) {
  if (typeof type !== 'object') return undefined

  switch (type) {
    case tds.TYPES.Char: return TYPES.Char
    case tds.TYPES.NChar: return TYPES.NChar
    case tds.TYPES.VarChar: return TYPES.VarChar
    case tds.TYPES.NVarChar: return TYPES.NVarChar
    case tds.TYPES.Text: return TYPES.Text
    case tds.TYPES.NText: return TYPES.NText
    case tds.TYPES.Int: return TYPES.Int
    case tds.TYPES.BigInt: return TYPES.BigInt
    case tds.TYPES.TinyInt: return TYPES.TinyInt
    case tds.TYPES.SmallInt: return TYPES.SmallInt
    case tds.TYPES.Bit: return TYPES.Bit
    case tds.TYPES.Float: return TYPES.Float
    case tds.TYPES.Real: return TYPES.Real
    case tds.TYPES.Money: return TYPES.Money
    case tds.TYPES.SmallMoney: return TYPES.SmallMoney
    case tds.TYPES.Numeric: return TYPES.Numeric
    case tds.TYPES.Decimal: return TYPES.Decimal
    case tds.TYPES.DateTime: return TYPES.DateTime
    case tds.TYPES.Time: return TYPES.Time
    case tds.TYPES.Date: return TYPES.Date
    case tds.TYPES.DateTime2: return TYPES.DateTime2
    case tds.TYPES.DateTimeOffset: return TYPES.DateTimeOffset
    case tds.TYPES.SmallDateTime: return TYPES.SmallDateTime
    case tds.TYPES.UniqueIdentifier: return TYPES.UniqueIdentifier
    case tds.TYPES.Image: return TYPES.Image
    case tds.TYPES.Binary: return TYPES.Binary
    case tds.TYPES.VarBinary: return TYPES.VarBinary
    case tds.TYPES.Xml: return TYPES.Xml
    case tds.TYPES.UDT: return TYPES.UDT
    case tds.TYPES.TVP: return TYPES.TVP
    case tds.TYPES.Variant: return TYPES.Variant
    default:
      switch (type.id) {
        case N_TYPES.BitN: return TYPES.Bit
        case N_TYPES.NumericN: return TYPES.Numeric
        case N_TYPES.DecimalN: return TYPES.Decimal
        case N_TYPES.IntN:
          if (length === 8) return TYPES.BigInt
          if (length === 4) return TYPES.Int
          if (length === 2) return TYPES.SmallInt
          return TYPES.TinyInt
        case N_TYPES.FloatN:
          if (length === 8) return TYPES.Float
          return TYPES.Real
        case N_TYPES.MoneyN:
          if (length === 8) return TYPES.Money
          return TYPES.SmallMoney
        case N_TYPES.DateTimeN:
          if (length === 8) return TYPES.DateTime
          return TYPES.SmallDateTime
      }
  }
}

const createColumns = function (metadata, arrayRowMode) {
  let out = {}
  if (arrayRowMode) out = []
  for (let index = 0, length = metadata.length; index < length; index++) {
    const column = metadata[index]
    const outColumn = {
      index,
      name: column.colName,
      length: column.dataLength,
      type: getMssqlType(column.type, column.dataLength),
      scale: column.scale,
      precision: column.precision,
      nullable: !!(column.flags & 0x01),
      caseSensitive: !!(column.flags & 0x02),
      identity: !!(column.flags & 0x10),
      readOnly: !(column.flags & 0x0C)
    }

    if (column.udtInfo) {
      outColumn.udt = {
        name: column.udtInfo.typeName,
        database: column.udtInfo.dbname,
        schema: column.udtInfo.owningSchema,
        assembly: column.udtInfo.assemblyName
      }

      if (DECLARATIONS[column.udtInfo.typeName]) {
        outColumn.type = DECLARATIONS[column.udtInfo.typeName]
      }
    }

    if (arrayRowMode) {
      out.push(outColumn)
    } else {
      out[column.colName] = outColumn
    }
  }

  return out
}

const valueCorrection = function (value, metadata) {
  const type = getMssqlType(metadata.type, metadata.dataLength)
  if (valueHandler.has(type)) {
    return valueHandler.get(type)(value)
  } else if ((metadata.type === tds.TYPES.UDT) && (value != null)) {
    if (UDT[metadata.udtInfo.typeName]) {
      return UDT[metadata.udtInfo.typeName](value)
    } else {
      return value
    }
  } else {
    return value
  }
}

// tedious only compares a length as a number, so `max` is passed as the length it stands
// for. As a word it compares false against the type's maximum both ways, and tedious then
// writes a `max` value without its terminator.
const tediousLength = function (length) {
  return typeof length === 'string' && length.trim().toLowerCase() === 'max' ? MAX : length
}

// tedious writes a TVP column with the length it is given, without resolving a missing one,
// and a missing length fails the same comparisons as `max`. These types are given `max`,
// which is how tedious wrote them before it compared the length both ways.
const MAX_LENGTH_TYPES = new Set([tds.TYPES.NVarChar, tds.TYPES.VarChar, tds.TYPES.VarBinary])

const parameterCorrection = function (value) {
  if (value instanceof Table) {
    const tvp = {
      name: value.name,
      schema: value.schema,
      columns: [],
      rows: value.rows
    }

    for (const col of value.columns) {
      const tediousType = getTediousType(col.type)
      if (tediousType === tds.TYPES.Variant) {
        throw new RequestError(`Column '${col.name}' in TVP '${value.schema ? value.schema + '.' : ''}${value.name}' uses sql_variant which is not supported by the tedious driver for TVP column types. Consider using a more specific data type.`, 'EARGS')
      }
      tvp.columns.push({
        name: col.name,
        type: tediousType,
        length: col.length == null && MAX_LENGTH_TYPES.has(tediousType) ? MAX : tediousLength(col.length),
        scale: col.scale,
        precision: col.precision
      })
    }

    return tvp
  } else {
    return value
  }
}

class Request extends BaseRequest {
  /*
  Record the error that made the server roll back the transaction that the request ran in.
  The request of a prepared statement has the statement as its parent, so the transaction
  is the parent of the statement.
  */

  _recordAbortReason (reason) {
    let transaction = this.parent
    while (transaction && !(transaction instanceof BaseTransaction)) {
      transaction = transaction.parent
    }

    if (reason && transaction && transaction._aborted) {
      transaction._abortReason = reason
    }
  }

  /*
  Add the error that tedious gives the callback of a request to `errors`, and emit it in stream
  mode. `errors` already has each error from the server, because the connection emits each one
  while the request runs. So only an error that tedious makes, such as a timeout, is new. When
  the server sends two or more errors, tedious 15+ gives one AggregateError that holds them all.
  They are the last errors in `errors`, so each one is compared with the error in its position.
  */

  _addCallbackError (err, errors) {
    if (!err) return

    const reported = Array.isArray(err.errors) ? err.errors : [err]
    // the position in `errors` of the first reported error; below 0 if fewer were collected
    const start = errors.length - reported.length

    reported.forEach((e, i) => {
      const collected = errors[start + i]
      if (collected && collected.message === e.message) return

      e = new RequestError(e, 'EREQUEST')
      if (this.stream) this.emit('error', e)
      errors.push(e)
    })
  }

  /*
  Execute specified sql batch.
  */

  _batch (batch, callback) {
    this._isBatch = true
    this._query(batch, callback)
  }

  /*
  Bulk load.
  */

  _bulk (table, options, callback) {
    super._bulk(table, options, err => {
      if (err) return callback(err)

      try {
        table._makeBulk()
        // Checked before a connection is borrowed, so that a rejected name cannot leave
        // the pool short of one.
        table.columns.forEach(col => {
          assertSafeColumnName(col.name)
          getTediousBulkType(col)
        })
        // tedious writes the path as it is into `insert bulk`, and so does `create table`, which
        // also takes the table's name; both are checked again where they are written.
        assertSafeTableName(table.path)
        if (table.create) table.declare()
        // tedious writes these into `insert bulk ... WITH (ORDER (<key> <direction>))`
        // UNQUOTED — unlike a column name, which it emits as `[name]`. So the quoted-identifier
        // rule does not apply here: what matters is that the key cannot end the clause. It is
        // checked as an identifier, bare or quoted, which is what that position accepts. The
        // checked keys are rebuilt into the options actually handed to the driver, so the value
        // that was validated is the one emitted even if the caller's object changes after.
      } catch (e) {
        return callback(new RequestError(e, 'EREQUEST'))
      }

      if (!table.name) {
        return callback(new RequestError('Table name must be specified for bulk insert.', 'ENAME'))
      }

      if (table.name.charAt(0) === '@') {
        return callback(new RequestError("You can't use table variables for bulk insert.", 'ENAME'))
      }

      const errors = []
      const errorHandlers = {}
      let hasReturned = false

      const handleError = (doReturn, connection, info) => {
        let err = new Error(info.message)
        err.info = info
        err = new RequestError(err, 'EREQUEST')

        if (this.stream) {
          this.emit('error', err)
        } else {
          if (doReturn && !hasReturned) {
            if (connection) {
              for (const event in errorHandlers) {
                connection.removeListener(event, errorHandlers[event])
              }

              this.parent.release(connection)
            }

            hasReturned = true
            callback(err)
          }
        }

        // we must collect errors even in stream mode
        errors.push(err)
      }

      const handleInfo = msg => {
        this.emit('info', {
          message: msg.message,
          number: msg.number,
          state: msg.state,
          class: msg.class,
          lineNumber: msg.lineNumber,
          serverName: msg.serverName,
          procName: msg.procName
        })
      }

      this.parent.acquire(this, (err, connection) => {
        const callbackWithRelease = (err, ...args) => {
          try {
            this.parent.release(connection)
          } catch (e) {
            // noop
          }
          this._recordAbortReason(err || errors[errors.length - 1])
          callback(err, ...args)
        }
        if (err) return callbackWithRelease(err)

        debug('connection(%d): borrowed to request #%d', IDS.get(connection), IDS.get(this))

        if (this.canceled) {
          debug('request(%d): canceled', IDS.get(this))
          return callbackWithRelease(new RequestError('Canceled.', 'ECANCEL'))
        }

        this._cancel = () => {
          debug('request(%d): cancel', IDS.get(this))
          connection.cancel()
        }

        // attach handler to handle multiple error messages
        connection.on('infoMessage', errorHandlers.infoMessage = handleInfo)
        connection.on('errorMessage', errorHandlers.errorMessage = handleError.bind(null, false, connection))
        connection.on('error', errorHandlers.error = handleError.bind(null, true, connection))

        const done = (err, rowCount) => {
          this._addCallbackError(err, errors)

          delete this._cancel

          let error
          if (errors.length && !this.stream) {
            error = errors.pop()
            error.precedingErrors = errors
          }

          if (!hasReturned) {
            for (const event in errorHandlers) {
              connection.removeListener(event, errorHandlers[event])
            }

            hasReturned = true

            if (this.stream) {
              callbackWithRelease(null, rowCount)
            } else {
              callbackWithRelease(error, rowCount)
            }
          }
        }

        // A connection is held from here on, so anything that can throw has to hand the
        // error back through `done`, which releases it. That includes newBulkLoad itself:
        // tedious validates the bulk options there and throws for a bad `order` direction,
        // which would otherwise strand the borrowed connection.
        let bulk
        let statement
        try {
          let bulkOptions = options
          if (options && options.order) {
            bulkOptions = Object.assign({}, options, {
              order: Object.fromEntries(Object.entries(options.order)
                .map(([key, direction]) => [assertSafeTypeName(key), direction]))
            })
          }
          bulk = connection.newBulkLoad(assertSafeTableName(table.path), bulkOptions, done)
          for (const col of table.columns) {
            const type = getTediousBulkType(col)
            // tedious resolves a missing length to 4000 or 8000, but Table#declare creates
            // such a column as `max`, and the server will not load a sized column into a
            // `max` one, so with table.create the column is sent as `max`, even when the
            // table turns out to exist already. Without it the target's column types are
            // not known here, so the column keeps the length tedious gives it.
            const length = assertSafeTypeSize(col.length)
            // tedious emits this name as a quoted identifier of its own when it builds
            // the `insert bulk` statement, so it is checked here as well as in
            // Table#declare, in case the name changed since it was checked above.
            bulk.addColumn(assertSafeColumnName(col.name), type, { nullable: col.nullable, length: length == null && table.create && MAX_LENGTH_TYPES.has(type) ? MAX : tediousLength(length), scale: assertSafeTypeSize(col.scale), precision: assertSafeTypeSize(col.precision) })
          }

          if (table.create) {
            // the path as it is checked and written, so the table looked up is the one created
            const objectid = table.temporary ? `tempdb..[${table.name}]` : assertSafeTableName(table.path)
            statement = `if object_id('${objectid.replace(/'/g, '\'\'')}') is null ${table.declare()}`
          }
        } catch (e) {
          return done(e)
        }

        if (table.create) {
          const req = new tds.Request(statement, err => {
            if (err) return done(err)

            connection.execBulkLoad(bulk, table.rows)
          })
          if (typeof this.overrides.requestTimeout === 'number') {
            req.setTimeout(this.overrides.requestTimeout)
          }
          this._setCurrentRequest(req)

          connection.execSqlBatch(req)
        } else {
          connection.execBulkLoad(bulk, table.rows)
        }
      })
    })
  }

  /*
  Execute specified sql command.
  */

  _query (command, callback) {
    super._query(command, err => {
      if (err) return callback(err)

      const recordsets = []
      const recordsetcolumns = []
      const errors = []
      const errorHandlers = {}
      const output = {}
      const rowsAffected = []

      let columns = {}
      let recordset = []
      // the columns of the SELECT that is added to a batch to return its output parameters, the
      // row that SELECT gives, and whether the current result set is that SELECT
      let batchLastRow = null
      let batchOutputColumns = null
      let isOutputRecordset = false
      let arrayRowMode = false
      let isChunkedRecordset = false
      let chunksBuffer = null
      let hasReturned = false
      // what a value handler threw, and how many errors came before it
      let handlerError = null
      let handlerErrorAt = 0

      // A value handler runs from tedious's 'row' event, and what it throws must not get out
      // into tedious: tedious 19 lets it out of the socket's data handler, where it crashes the
      // process or leaves the request waiting with its connection, and tedious 20 closes the
      // connection over it. The request fails instead, as it would on an error from the server
      // that does not end the batch: a stream emits the error now, and the request fails with it
      // once tedious is through. It is kept out of `errors` until then, which tedious's own
      // errors are matched up against. The request runs to its end, and builds and emits no
      // more rows.
      const failOnValueHandler = thrown => {
        handlerError = valueHandlerError(thrown)
        handlerErrorAt = errors.length
        if (this.stream) this.emit('error', handlerError)
      }

      const handleError = (doReturn, connection, info) => {
        let err = new Error(info.message)
        err.info = info
        err = new RequestError(err, 'EREQUEST')

        if (this.stream) {
          this.emit('error', err)
        } else {
          if (doReturn && !hasReturned) {
            if (connection) {
              for (const event in errorHandlers) {
                connection.removeListener(event, errorHandlers[event])
              }

              this.parent.release(connection)
            }

            hasReturned = true
            callback(err)
          }
        }

        // we must collect errors even in stream mode
        errors.push(err)
      }

      const handleInfo = msg => {
        this.emit('info', {
          message: msg.message,
          number: msg.number,
          state: msg.state,
          class: msg.class,
          lineNumber: msg.lineNumber,
          serverName: msg.serverName,
          procName: msg.procName
        })
      }

      this.parent.acquire(this, (err, connection, config) => {
        if (err) return callback(err)

        debug('connection(%d): borrowed to request #%d', IDS.get(connection), IDS.get(this))

        let row

        if (this.canceled) {
          debug('request(%d): canceled', IDS.get(this))
          this.parent.release(connection)
          return callback(new RequestError('Canceled.', 'ECANCEL'))
        }

        this._cancel = () => {
          debug('request(%d): cancel', IDS.get(this))
          connection.cancel()
        }

        // attach handler to handle multiple error messages
        connection.on('infoMessage', errorHandlers.infoMessage = handleInfo)
        connection.on('errorMessage', errorHandlers.errorMessage = handleError.bind(null, false, connection))
        connection.on('error', errorHandlers.error = handleError.bind(null, true, connection))

        // Give up before the request is sent: the listeners attached just above have to
        // come off the connection before it goes back to the pool, or they accumulate on
        // it and fire for whoever borrows it next.
        const abandon = (err) => {
          delete this._cancel

          if (hasReturned) {
            return
          }

          for (const event in errorHandlers) {
            connection.removeListener(event, errorHandlers[event])
          }

          this.parent.release(connection)
          hasReturned = true

          return callback(err)
        }

        debug('request(%d): query', IDS.get(this), command)

        const req = new tds.Request(command, err => {
          this._addCallbackError(err, errors)

          // what a value handler threw goes in among the errors where it came
          if (handlerError) errors.splice(handlerErrorAt, 0, handlerError)

          // process batch outputs. They come only from the SELECT that was added to the end of the
          // batch, so the last result set must be that SELECT: it does not run if the batch ends
          // before it, with RETURN for example
          if (batchOutputColumns && isOutputRecordset) {
            if (!this.stream) recordsets.pop()

            for (const name in batchLastRow) {
              const value = batchLastRow[name]
              if (name !== '___return___') {
                output[name] = value
              }
            }
          }

          delete this._cancel

          let error
          if (errors.length && !this.stream) {
            error = errors.pop()
            error.precedingErrors = errors
          }

          if (!hasReturned) {
            for (const event in errorHandlers) {
              connection.removeListener(event, errorHandlers[event])
            }

            this.parent.release(connection)
            this._recordAbortReason(error || errors[errors.length - 1])
            hasReturned = true

            if (error) {
              debug('request(%d): failed', IDS.get(this), error)
            } else {
              debug('request(%d): completed', IDS.get(this))
            }

            if (this.stream) {
              callback(null, null, output, rowsAffected, recordsetcolumns)
            } else {
              callback(error, recordsets, output, rowsAffected, recordsetcolumns)
            }
          }
        })

        if (typeof this.overrides.requestTimeout === 'number') {
          req.setTimeout(this.overrides.requestTimeout)
        }

        this._setCurrentRequest(req)

        req.on('columnMetadata', metadata => {
          // The appended SELECT needs named columns even in array row mode. A user SELECT
          // can also begin with ___return___, so match the full list in parameter order.
          // A stream does not emit that SELECT as a result of the batch.
          isOutputRecordset = batchOutputColumns !== null && metadata.length === batchOutputColumns.length &&
            batchOutputColumns.every((name, index) => metadata[index].colName === name)
          if (isOutputRecordset) batchLastRow = null
          arrayRowMode = this.arrayRowMode && !isOutputRecordset
          columns = createColumns(metadata, arrayRowMode)

          isChunkedRecordset = false
          if (metadata.length === 1 && (metadata[0].colName === JSON_COLUMN_ID || metadata[0].colName === XML_COLUMN_ID)) {
            isChunkedRecordset = true
            chunksBuffer = []
          }

          if (this.stream && !isOutputRecordset) {
            this.emit('recordset', columns)
          }
          if (arrayRowMode) recordsetcolumns.push(columns)
        })

        const doneHandler = (rowCount, more) => {
          if (rowCount != null) {
            rowsAffected.push(rowCount)
            if (this.stream) {
              this.emit('rowsaffected', rowCount)
            }
          }
          // this function is called even when select only set variables so we should skip adding a new recordset
          if (Object.keys(columns).length === 0) return

          if (isChunkedRecordset) {
            const concatenatedChunks = chunksBuffer.join('')
            if (columns[JSON_COLUMN_ID] && config.parseJSON === true) {
              try {
                if (concatenatedChunks === '') {
                  row = null
                } else {
                  row = JSON.parse(concatenatedChunks)
                }
              } catch (ex) {
                row = null
                const ex2 = new RequestError(new Error(`Failed to parse incoming JSON. ${ex.message}`), 'EJSON')

                if (this.stream) this.emit('error', ex2)

                // we must collect errors even in stream mode
                errors.push(ex2)
              }
            } else {
              row = {}
              row[Object.keys(columns)[0]] = concatenatedChunks
            }

            chunksBuffer = null

            if (this.stream) {
              // no more rows are emitted once a value handler has failed the request
              if (!handlerError) this.emit('row', row)
            } else {
              recordset.push(row)
            }
          }

          if (!this.stream) {
            // all rows of current recordset loaded
            Object.defineProperty(recordset, 'columns', {
              enumerable: false,
              configurable: true,
              value: columns
            })

            Object.defineProperty(recordset, 'toTable', {
              enumerable: false,
              configurable: true,
              value (name) { return Table.fromRecordset(this, name) }
            })

            recordsets.push(recordset)
          }

          recordset = []
          columns = {}
        }

        req.on('doneInProc', doneHandler) // doneInProc handlers are used in both queries and batches
        req.on('done', doneHandler) // done handlers are used in batches

        req.on('returnValue', (parameterName, value, metadata) => {
          output[parameterName] = value
        })

        req.on('row', columns => {
          if (!recordset) recordset = []

          // a value handler has failed the request, so its rows are no longer built, and no part
          // of a JSON or XML result is kept
          if (handlerError) return

          if (isChunkedRecordset) {
            return chunksBuffer.push(columns[0].value)
          }

          if (arrayRowMode) {
            row = []
          } else {
            row = {}
          }
          for (const col of columns) {
            try {
              col.value = valueCorrection(col.value, col.metadata)
            } catch (e) {
              // the row it failed on is dropped
              return failOnValueHandler(e)
            }

            if (arrayRowMode) {
              row.push(col.value)
            } else {
              const exi = row[col.metadata.colName]
              if (exi !== undefined) {
                if (exi instanceof Array) {
                  exi.push(col.value)
                } else {
                  row[col.metadata.colName] = [exi, col.value]
                }
              } else {
                row[col.metadata.colName] = col.value
              }
            }
          }

          // the output values of a batch, which a stream does not emit as one of its results
          if (isOutputRecordset) batchLastRow = row

          if (this.stream) {
            if (!isOutputRecordset) this.emit('row', row)
          } else {
            recordset.push(row)
          }
        })

        if (this._isBatch) {
          if (Object.keys(this.parameters).length) {
            // tedious writes a query() parameter with the useUTC option of the connection, so the
            // literal for a Date uses it too. tedious does not give the options to validate().
            const { useUTC } = connection.config.options

            for (const name in this.parameters) {
              if (!objectHasProperty(this.parameters, name)) {
                continue
              }
              const param = this.parameters[name]

              try {
                param.value = getTediousType(param.type).validate(param.value, this.parent.collation)
              } catch (e) {
                e.message = `Validation failed for parameter '${name}'. ${e.message}`
                return abandon(new RequestError(e, 'EPARAM'))
              }
            }

            const declarations = []
            try {
              for (const name in this.parameters) {
                if (!objectHasProperty(this.parameters, name)) {
                  continue
                }
                const param = this.parameters[name]
                // a connection is held here, so a rejected declaration has to be reported
                // through the path that releases it
                declarations.push(`@${name} ${declare(param.type, param)}`)
              }
            } catch (e) {
              return abandon(new RequestError(e, 'EREQUEST'))
            }

            const assigns = []
            for (const name in this.parameters) {
              if (!objectHasProperty(this.parameters, name)) {
                continue
              }
              const param = this.parameters[name]
              assigns.push(`@${name} = ${cast(param.value, param.type, { scale: param.scale, useUTC })}`)
            }

            const outputNames = []
            for (const name in this.parameters) {
              if (!objectHasProperty(this.parameters, name)) {
                continue
              }
              const param = this.parameters[name]
              if (param.io === 2) {
                outputNames.push(name)
              }
            }

            let outputSelect = ''
            if (outputNames.length) {
              batchOutputColumns = ['___return___', ...outputNames]
              const selects = outputNames.map(name => `@${name} as [${name}]`)
              outputSelect = `select 1 as [___return___], ${selects.join(', ')}`
            }

            // The newline ends a `--` comment at the end of the batch, so that the comment does not
            // hide the SELECT of the output parameters. The semicolon comes after it, because a
            // MERGE statement must end with one.
            req.sqlTextOrProcedure = `declare ${declarations.join(', ')};select ${assigns.join(', ')};${req.sqlTextOrProcedure}\n;${outputSelect}`
          }
        }

        try {
          if (!this._isBatch) {
            for (const name in this.parameters) {
              if (!objectHasProperty(this.parameters, name)) {
                continue
              }
              const param = this.parameters[name]
              // tedious builds the sp_executesql declaration from these, so a rejected size
              // has to be reported through the path that releases the connection
              if (param.io === 1) {
                req.addParameter(param.name, getTediousType(param.type), parameterCorrection(param.value), { length: tediousLength(assertSafeTypeSize(param.length)), scale: assertSafeTypeSize(param.scale), precision: assertSafeTypeSize(param.precision) })
              } else {
                req.addOutputParameter(param.name, getTediousType(param.type), parameterCorrection(param.value), { length: tediousLength(assertSafeTypeSize(param.length)), scale: assertSafeTypeSize(param.scale), precision: assertSafeTypeSize(param.precision) })
              }
            }
          }
        } catch (e) {
          return abandon(new RequestError(e, 'EREQUEST'))
        }

        try {
          connection[this._isBatch ? 'execSqlBatch' : 'execSql'](req)
        } catch (error) {
          handleError(true, connection, error)
        }
      })
    })
  }

  /*
  Execute stored procedure with specified parameters.
  */

  _execute (procedure, callback) {
    super._execute(procedure, err => {
      if (err) return callback(err)

      const recordsets = []
      const recordsetcolumns = []
      const errors = []
      const errorHandlers = {}
      const output = {}
      const rowsAffected = []

      let columns = {}
      let recordset = []
      let returnValue = 0
      let isChunkedRecordset = false
      let chunksBuffer = null
      let hasReturned = false
      // what a value handler threw, and how many errors came before it
      let handlerError = null
      let handlerErrorAt = 0

      // A value handler runs from tedious's 'row' event, and what it throws must not get out
      // into tedious: tedious 19 lets it out of the socket's data handler, where it crashes the
      // process or leaves the request waiting with its connection, and tedious 20 closes the
      // connection over it. The request fails instead, as it would on an error from the server
      // that does not end the batch: a stream emits the error now, and the request fails with it
      // once tedious is through. It is kept out of `errors` until then, which tedious's own
      // errors are matched up against. The request runs to its end, and builds and emits no
      // more rows.
      const failOnValueHandler = thrown => {
        handlerError = valueHandlerError(thrown)
        handlerErrorAt = errors.length
        if (this.stream) this.emit('error', handlerError)
      }

      const handleError = (doReturn, connection, info) => {
        let err = new Error(info.message)
        err.info = info
        err = new RequestError(err, 'EREQUEST')

        if (this.stream) {
          this.emit('error', err)
        } else {
          if (doReturn && !hasReturned) {
            if (connection) {
              for (const event in errorHandlers) {
                connection.removeListener(event, errorHandlers[event])
              }

              this.parent.release(connection)
            }

            hasReturned = true
            callback(err)
          }
        }

        // we must collect errors even in stream mode
        errors.push(err)
      }

      const handleInfo = msg => {
        this.emit('info', {
          message: msg.message,
          number: msg.number,
          state: msg.state,
          class: msg.class,
          lineNumber: msg.lineNumber,
          serverName: msg.serverName,
          procName: msg.procName
        })
      }

      this.parent.acquire(this, (err, connection, config) => {
        if (err) return callback(err)

        debug('connection(%d): borrowed to request #%d', IDS.get(connection), IDS.get(this))

        let row

        if (this.canceled) {
          debug('request(%d): canceled', IDS.get(this))
          this.parent.release(connection)
          return callback(new RequestError('Canceled.', 'ECANCEL'))
        }

        this._cancel = () => {
          debug('request(%d): cancel', IDS.get(this))
          connection.cancel()
        }

        // attach handler to handle multiple error messages
        connection.on('infoMessage', errorHandlers.infoMessage = handleInfo)
        connection.on('errorMessage', errorHandlers.errorMessage = handleError.bind(null, false, connection))
        connection.on('error', errorHandlers.error = handleError.bind(null, true, connection))

        // A connection is held from here on. handleError builds a fresh Error and would
        // relabel a rejected identifier as EREQUEST, so anything that can throw here is
        // handed back through this instead, which keeps the code and releases the connection.
        const abandon = (err) => {
          delete this._cancel

          if (hasReturned) {
            return
          }

          for (const event in errorHandlers) {
            connection.removeListener(event, errorHandlers[event])
          }

          this.parent.release(connection)
          hasReturned = true

          return callback(err)
        }

        let procedureName
        try {
          procedureName = assertSafeProcedureName(procedure)
        } catch (e) {
          // wrapped like every other rejection here, so the caller sees the same error class
          // whichever driver is in use; MSSQLError keeps the EINJECT code through the wrap
          return abandon(new RequestError(e, 'EREQUEST'))
        }

        if (debug.enabled) {
          // log stored procedure executions and provided parameters
          const params = Object.keys(this.parameters).map(k => this.parameters[k])
          // cut long string parameters short to keep log somewhat clean
          const logValue = s => typeof s === 'string' && s.length > 50 ? s.substring(0, 47) + '...' : s
          // format parameter names as 'my_parameter [sql.Int]'
          const logName = param => param.name + ' [sql.' + param.type.name + ']'
          const logParams = {}
          params.forEach(p => { logParams[logName(p)] = logValue(p.value) })
          debug('request(%d): execute %s %O', IDS.get(this), procedure, logParams)
        }

        const req = new tds.Request(procedureName, err => {
          this._addCallbackError(err, errors)

          // what a value handler threw goes in among the errors where it came
          if (handlerError) errors.splice(handlerErrorAt, 0, handlerError)

          delete this._cancel

          let error
          if (errors.length && !this.stream) {
            error = errors.pop()
            error.precedingErrors = errors
          }

          if (!hasReturned) {
            for (const event in errorHandlers) {
              connection.removeListener(event, errorHandlers[event])
            }

            this.parent.release(connection)
            this._recordAbortReason(error || errors[errors.length - 1])
            hasReturned = true

            if (error) {
              debug('request(%d): failed', IDS.get(this), error)
            } else {
              debug('request(%d): complete', IDS.get(this))
            }

            if (this.stream) {
              callback(null, null, output, returnValue, rowsAffected, recordsetcolumns)
            } else {
              callback(error, recordsets, output, returnValue, rowsAffected, recordsetcolumns)
            }
          }
        })

        if (typeof this.overrides.requestTimeout === 'number') {
          req.setTimeout(this.overrides.requestTimeout)
        }

        this._setCurrentRequest(req)

        req.on('columnMetadata', metadata => {
          columns = createColumns(metadata, this.arrayRowMode)

          isChunkedRecordset = false
          if ((metadata.length === 1) && (metadata[0].colName === JSON_COLUMN_ID || metadata[0].colName === XML_COLUMN_ID)) {
            isChunkedRecordset = true
            chunksBuffer = []
          }

          if (this.stream) this.emit('recordset', columns)
          if (this.arrayRowMode) recordsetcolumns.push(columns)
        })

        req.on('row', columns => {
          if (!recordset) recordset = []

          // a value handler has failed the request, so its rows are no longer built, and no part
          // of a JSON or XML result is kept
          if (handlerError) return

          if (isChunkedRecordset) {
            return chunksBuffer.push(columns[0].value)
          }

          if (this.arrayRowMode) {
            row = []
          } else {
            row = {}
          }
          for (const col of columns) {
            try {
              col.value = valueCorrection(col.value, col.metadata)
            } catch (e) {
              // the row it failed on is dropped
              return failOnValueHandler(e)
            }

            if (this.arrayRowMode) {
              row.push(col.value)
            } else {
              const exi = row[col.metadata.colName]
              if (exi !== undefined) {
                if (exi instanceof Array) {
                  exi.push(col.value)
                } else {
                  row[col.metadata.colName] = [exi, col.value]
                }
              } else {
                row[col.metadata.colName] = col.value
              }
            }
          }

          if (this.stream) {
            this.emit('row', row)
          } else {
            recordset.push(row)
          }
        })

        req.on('doneInProc', (rowCount, more) => {
          if (rowCount != null) {
            rowsAffected.push(rowCount)
            if (this.stream) {
              this.emit('rowsaffected', rowCount)
            }
          }

          // filter empty recordsets when NOCOUNT is OFF
          if (Object.keys(columns).length === 0) return

          if (isChunkedRecordset) {
            if (columns[JSON_COLUMN_ID] && config.parseJSON === true) {
              try {
                if (chunksBuffer.length === 0) {
                  row = null
                } else {
                  row = JSON.parse(chunksBuffer.join(''))
                }
              } catch (ex) {
                row = null
                const ex2 = new RequestError(new Error(`Failed to parse incoming JSON. ${ex.message}`), 'EJSON')

                if (this.stream) this.emit('error', ex2)

                // we must collect errors even in stream mode
                errors.push(ex2)
              }
            } else {
              row = {}
              row[Object.keys(columns)[0]] = chunksBuffer.join('')
            }

            chunksBuffer = null

            if (this.stream) {
              // no more rows are emitted once a value handler has failed the request
              if (!handlerError) this.emit('row', row)
            } else {
              recordset.push(row)
            }
          }

          if (!this.stream) {
            // all rows of current recordset loaded
            Object.defineProperty(recordset, 'columns', {
              enumerable: false,
              configurable: true,
              value: columns
            })

            Object.defineProperty(recordset, 'toTable', {
              enumerable: false,
              configurable: true,
              value (name) { return Table.fromRecordset(this, name) }
            })

            recordsets.push(recordset)
          }

          recordset = []
          columns = {}
        })

        req.on('doneProc', (rowCount, more, returnStatus) => {
          returnValue = returnStatus
        })

        req.on('returnValue', (parameterName, value, metadata) => {
          output[parameterName] = value
        })

        try {
          for (const name in this.parameters) {
            if (!objectHasProperty(this.parameters, name)) {
              continue
            }
            const param = this.parameters[name]
            if (param.io === 1) {
              req.addParameter(param.name, getTediousType(param.type), parameterCorrection(param.value), { length: tediousLength(assertSafeTypeSize(param.length)), scale: assertSafeTypeSize(param.scale), precision: assertSafeTypeSize(param.precision) })
            } else {
              req.addOutputParameter(param.name, getTediousType(param.type), parameterCorrection(param.value), { length: tediousLength(assertSafeTypeSize(param.length)), scale: assertSafeTypeSize(param.scale), precision: assertSafeTypeSize(param.precision) })
            }
          }

          connection.callProcedure(req)
        } catch (error) {
          return abandon(error instanceof RequestError ? error : new RequestError(error, 'EREQUEST'))
        }
      })
    })
  }

  _pause () {
    super._pause()
    if (this._currentRequest) {
      this._currentRequest.pause()
    }
  }

  _resume () {
    super._resume()
    if (this._currentRequest) {
      this._currentRequest.resume()
    }
  }
}

module.exports = Request
