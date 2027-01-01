'use strict'

const assert = require('node:assert')
const net = require('node:net')
const stream = require('node:stream')
const { join } = require('node:path')
const { readFileSync } = require('node:fs')
const { format } = require('node:util')
const ISOLATION_LEVELS = require('../../lib/isolationlevel')
const versionHelper = require('./versionhelper')
const { ConnectionPool } = require('../../lib/base')

process.on('unhandledRejection', (reason, p) => {
  console.log('Unhandled Rejection at: Promise', p, 'reason:', reason)
  // application specific logging, throwing an error, or other logic here
})

class WritableStream extends stream.Writable {
  constructor () {
    super({
      objectMode: true
    })

    this.cache = []
  }

  _write (chunk, encoding, callback) {
    this.cache.push(chunk)
    setImmediate(() => callback(null))
  }
}

// read afresh for each test: tests change the config they are given, and a copy that
// require() caches would carry the change into every test that comes after
const readConfig = () => {
  return JSON.parse(readFileSync(join(__dirname, '../.mssql.json'), 'utf8'))
}

// waits for `promise`, and fails with `message` if it does not settle within `ms`, so a test
// whose wait never ends fails at once and does not wait for the mocha timeout
const within = (promise, message, ms = 5000) => {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

module.exports = (sql, driver) => {
  class TestRequest extends sql.Request {
    execute (method) {
      const results = []
      this.stream = false

      return new Promise((resolve, reject) => {
        // Callback style
        super.execute(method, (err, result) => {
          if (err) return reject(err)
          resolve(result)
        })
      }).then(result => {
        result.recordsets.forEach(recordset => Object.defineProperty(recordset, 'columns', { enumerable: true })) // Make columns enumerable for tests
        results.push(result)

        // Promise style
        return super.execute(method)
      }).then(result => {
        result.recordsets.forEach(recordset => Object.defineProperty(recordset, 'columns', { enumerable: true })) // Make columns enumerable for tests
        results.push(result)

        // Stream style
        return new Promise((resolve, reject) => {
          const recordsets = []
          const errors = []
          const recordsetcolumns = []

          this.stream = true
          super.execute(method)

          this.on('recordset', (columns) => {
            const recordset = []
            recordset.columns = columns
            recordsets.push(recordset)
            if (this.arrayRowMode) {
              let hasReturnColumn = false
              for (let i = 0; i < columns.length; i++) {
                if (columns[i].name === '___return___') {
                  hasReturnColumn = true
                  break
                }
              }
              if (!hasReturnColumn) recordsetcolumns.push(columns)
            }
          })
          this.on('row', row => recordsets[recordsets.length - 1].push(row))
          this.on('error', err => errors.push(err))
          this.on('done', result => {
            if (errors.length) return reject(errors.pop())
            if (this.arrayRowMode) result.columns = recordsetcolumns
            resolve(Object.assign(result, {
              recordsets,
              recordset: recordsets[0]
            }))
          })
        })
      }).then(result => {
        results.push(result)

        return new Promise((resolve, reject) => {
          assert.deepStrictEqual(results[0], results[1])
          assert.deepStrictEqual(results[1], results[2])

          assert.deepStrictEqual(results[0].output, results[1].output)
          assert.deepStrictEqual(results[1].output, results[2].output)

          resolve(results[0])
        })
      })
    }
  }

  class TestPreparedStatement extends sql.PreparedStatement {

  }

  class TestTransaction extends sql.Transaction {

  }

  class MSSQLTestType extends sql.Table {
    constructor () {
      super('dbo.MSSQLTestType')

      this.columns.add('a', sql.VarChar(50))
      this.columns.add('b', sql.Int)
    }
  }

  // prepares a statement in a transaction, has the server roll the transaction back, and then
  // has the next caller get the connection: another transaction, or with `beginsAgain` the same
  // transaction begun again
  const preparedStatementInTransactionTheServerRollsBack = (config, beginsAgain, done) => {
    // with one connection in the pool, the connection that the transaction gives back is
    // the one that the next caller gets
    const pool = new sql.ConnectionPool(Object.assign({}, config, {
      pool: { min: 0, max: 1, acquireTimeoutMillis: 5000 },
      options: Object.assign({}, config.options, { abortTransactionOnError: true })
    }))
    pool.connect().then(async () => {
      const tran = new sql.Transaction(pool)
      await tran.begin()
      const ps = new sql.PreparedStatement(tran)
      ps.input('divisor', sql.Int)
      await ps.prepare('select 1 / @divisor as quotient')
      const handle = ps._handle

      // the error has the server roll the transaction back
      await assert.rejects(ps.execute({ divisor: 0 }), { code: 'EREQUEST' })

      const next = beginsAgain ? tran : new sql.Transaction(pool)
      await next.begin()
      try {
        await assert.rejects(ps.execute({ divisor: 1 }), err => {
          assert.ok(err instanceof sql.TransactionError, `execute() should reject with a TransactionError, got ${err}`)
          assert.strictEqual(err.code, 'EABORT')
          return true
        }, 'the statement should not run in the transaction that now has the connection')
        await ps.unprepare()
        assert.strictEqual(ps.prepared, false, 'unprepare() should release the statement')
        // the handle is still allocated, so unprepare() did not free it on the session, and the
        // transaction that now has the connection can still use it
        const result = await next.request().input('handle', sql.Int, handle).query('select @@trancount as trancount; exec sp_execute @handle, 1')
        assert.strictEqual(result.recordsets[0][0].trancount, 1, 'the transaction that now has the connection should still be open')
        assert.strictEqual(result.recordsets[1][0].quotient, 1)
      } finally {
        // an assertion that failed above may have had the server roll this back too
        await next.rollback().catch(() => {})
      }

      await tran.begin()
      const result = await tran.request().query('select @@trancount as trancount')
      assert.strictEqual(result.recordset[0].trancount, 1, 'the transaction should begin again')
      await tran.commit()
    }).then(() => pool.close()).then(() => done(), err => {
      // reported first, as closing the pool waits for a connection that is still lent out
      done(err)
      pool.close().catch(() => {})
    })
  }

  return {
    'config validation' (done) {
      const config = {
        ...readConfig()
      }
      Object.assign(config.options, {
        useColumnNames: false
      })
      assert.throws(() => new ConnectionPool(config), err => {
        assert.strictEqual(err.message, 'Invalid options `useColumnNames`, use `arrayRowMode` instead')
        assert.strictEqual(err.code, 'EARGS', 'the error should have a code')
        return true
      })
      // eslint-disable-next-line no-new
      new ConnectionPool(config, (err) => {
        try {
          assert.strictEqual(err.message, 'Invalid options `useColumnNames`, use `arrayRowMode` instead')
          assert.strictEqual(err.code, 'EARGS', 'the error should have a code')
        } catch (e) {
          done(e)
          return
        }
        done()
      })
      delete config.options.useColumnNames
    },
    'value handler' (done) {
      let callCount = 0
      const callArgs = []
      // assign a "spy" to the valuehandler for varchar
      sql.valueHandler.set(sql.TYPES.VarChar, function () { callCount++; callArgs.push(arguments); return arguments[0].toUpperCase() })
      sql.query('SELECT TOP 1 * FROM [streaming]  ').then((result) => {
        assert.strictEqual(callCount, 1)
        assert.strictEqual(result.recordset.length, 1)
        assert.notStrictEqual(result.recordset[0], callArgs[0])
        assert.notStrictEqual(result.recordset[0], callArgs[0][0].toUpperCase())
        done()
      }).catch(done)
    },
    'value handler for IntN types uses correct type' (done) {
      let bigIntCalls = 0
      let intCalls = 0
      let tinyIntCalls = 0
      const given = []
      sql.valueHandler.set(sql.TYPES.BigInt, (value) => { bigIntCalls++; given.push(value); return value })
      sql.valueHandler.set(sql.TYPES.Int, (value) => { intCalls++; given.push(value); return value })
      sql.valueHandler.set(sql.TYPES.TinyInt, (value) => { tinyIntCalls++; given.push(value); return value })
      sql.query('SELECT CAST(1 AS bigint) AS big, CAST(2 AS int) AS med, CAST(3 AS tinyint) AS tiny').then((result) => {
        assert.strictEqual(result.recordset.length, 1)
        assert.strictEqual(bigIntCalls, 1, 'BigInt handler should be called once')
        assert.strictEqual(intCalls, 1, 'Int handler should be called once')
        assert.strictEqual(tinyIntCalls, 1, 'TinyInt handler should be called once')
        assert.deepStrictEqual(given, ['1', 2, 3], 'each handler should be given the value as it is read: a bigint as a string, and any other integer as a number')
        done()
      }).catch(done)
    },
    'value handler is given null for a NULL value' (done) {
      const given = []
      sql.valueHandler.set(sql.TYPES.Int, (value) => { given.push(value); return value === null ? 'was null' : value })
      sql.query('SELECT CAST(NULL AS int) AS a, CAST(1 AS int) AS b').then((result) => {
        assert.deepStrictEqual(given, [null, 1], 'the handler should be given null for the NULL value, and the value for the other')
        assert.deepStrictEqual(result.recordset[0], { a: 'was null', b: 1 }, 'each value should be the one the handler returns')
        done()
      }).catch(done)
    },
    'value handler that throws' (config, mode, done) {
      const thrown = new Error('thrown by the value handler')
      const given = []
      // with one connection in the pool, nothing more can run unless the request gives it back
      const pool = new sql.ConnectionPool(Object.assign({}, config, { pool: { min: 0, max: 1, acquireTimeoutMillis: 5000 } }))
      const QUERY = 'SELECT n FROM (VALUES (1), (2), (3)) AS t (n) ORDER BY n; SELECT 4 AS m'

      // each returns the error the request failed with, and the rows that it emitted
      const run = {
        promise: request => request.query(QUERY).then(() => ({ err: null }), err => ({ err })),
        callback: request => new Promise(resolve => request.query(QUERY, err => resolve({ err }))),
        arrayRowMode: request => {
          request.arrayRowMode = true
          return request.query(QUERY).then(() => ({ err: null }), err => ({ err }))
        },
        execute: request => {
          request.input('stmt', sql.NVarChar, QUERY)
          return request.execute('sp_executesql').then(() => ({ err: null }), err => ({ err }))
        },
        stream: request => new Promise(resolve => {
          const rows = []
          let err = null
          request.stream = true
          request.on('row', row => rows.push(row))
          request.on('error', e => { err = err || e })
          request.on('done', () => resolve({ err, rows }))
          request.query(QUERY)
        }),
        readable: request => new Promise(resolve => {
          const rows = []
          const readable = request.toReadableStream()
          readable.on('data', row => rows.push(row))
          readable.on('error', err => resolve({ err, rows }))
          readable.on('end', () => resolve({ err: null, rows }))
          request.query(QUERY)
        })
      }[mode]

      pool.connect().then(() => {
        // marks the session, which a new connection would not have
        return pool.request().batch('SET CONTEXT_INFO 0x2a')
      }).then(() => {
        sql.valueHandler.set(sql.TYPES.Int, (value) => {
          given.push(value)
          if (value === 2) throw thrown
          return value * 10
        })
        return within(run(pool.request()), 'the request should fail')
      }).then(({ err, rows }) => {
        sql.valueHandler.clear()
        assert.ok(err instanceof sql.RequestError, `the request should fail with a RequestError, got ${err}`)
        assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
        assert.strictEqual(err.originalError, thrown, 'the error should keep what the handler threw')
        assert.deepStrictEqual(given, [1, 2], 'no handler should be called once one has thrown')
        if (rows) assert.deepStrictEqual(rows, [{ n: 10 }], 'only the row before the failure should be emitted')
        return within(pool.request().query('SELECT CONTEXT_INFO() AS c'), 'the pool should lend the connection out again')
      }).then(result => {
        assert.notStrictEqual(result.recordset[0].c, null, 'the request should give back the connection it was lent, not close it')
        return pool.close()
      }).then(() => done(), err => {
        sql.valueHandler.clear()
        // a pool that is missing a connection never finishes closing
        pool.close().catch(() => {})
        done(err)
      })
    },
    'bigint inputs' (done) {
      const req = new TestRequest()
      req.input('bigintparam', BigInt('4294967294'))
      done()
    },
    'stored procedure' (mode, done) {
      const req = new TestRequest()
      req.input('in', sql.Int, null)
      req.input('in2', sql.BigInt, 0)
      req.input('in3', sql.NVarChar, 'anystring')
      req.input('in4', sql.UniqueIdentifier, 'D916DD31-5CB3-44A7-83D4-2DD83E40279F')
      req.input('in5', sql.DateTime, new Date(1860, 0, 24, 1, 52))
      req.output('out', sql.Int)
      req.output('out2', sql.Int)
      req.output('out3', sql.UniqueIdentifier)
      req.output('out4', sql.DateTime)
      req.output('out5', sql.Char(10))
      req[mode](mode === 'batch' ? 'exec __test @in=@in, @in2=@in2, @in3=@in3, @in4=@in4, @in5=@in5, @out=@out output, @out2=@out2 output, @out3=@out3 output, @out4=@out4 output, @out5=@out5 output' : '__test').then(result => {
        // if (method !== 'batch') assert.strictEqual(result.returnValue, 11);
        assert.strictEqual(result.recordsets.length, 3)
        assert.strictEqual(result.recordsets[0].length, 2)
        assert.strictEqual(result.recordsets[0][0].a, 1)
        assert.strictEqual(result.recordsets[0][0].b, 2)
        assert.strictEqual(result.recordsets[0][1].a, 3)
        assert.strictEqual(result.recordsets[0][1].b, 4)
        assert.strictEqual(result.recordsets[1].length, 1)
        assert.strictEqual(result.recordsets[1][0].c, 5)
        assert.strictEqual(result.recordsets[1][0].d, 6)
        assert.strictEqual(result.recordsets[1][0].e.length, 3)

        assert.strictEqual(result.recordsets[1][0].e[0], 0)
        assert.strictEqual(result.recordsets[1][0].e[1], 111)
        assert.strictEqual(result.recordsets[1][0].e[2], 'asdf')

        assert.strictEqual(result.recordsets[1][0].f, null)
        assert.strictEqual(result.recordsets[1][0].g, 'anystring')
        assert.strictEqual(result.recordsets[2].length, 0)

        assert.strictEqual(result.output.out, 99)
        assert.strictEqual(result.output.out2, null)
        assert.strictEqual(result.output.out3, 'D916DD31-5CB3-44A7-83D4-2DD83E40279F')
        assert.strictEqual(result.output.out4.getTime(), +new Date(1860, 0, 24, 1, 52))
        assert.strictEqual(result.output.out5, 'anystring ')

        assert.strictEqual(result.recordsets[0].columns.a.index, 0)
        assert.strictEqual(result.recordsets[0].columns.b.index, 1)

        done()
      }).catch(done)
    },

    'user defined types' (done) {
      const req = new TestRequest()
      req.query("declare @g geography = geography::[Null];select geography::STGeomFromText('LINESTRING(-122.360 47.656, -122.343 47.656 )', 4326) as geography, geometry::STGeomFromText('LINESTRING (100 100 10.3 12, 20 180, 180 180)', 0) geometry, @g as nullgeography").then(result => {
        // console.dir rst[0].geography
        // console.dir rst[0].geometry

        // assert.deepStrictEqual rst[0].geography, sample1
        // assert.deepStrictEqual rst[0].geometry, sample2

        // GEOGRAPHY
        assert.strictEqual(result.recordset[0].geography.srid, 4326)
        assert.strictEqual(result.recordset[0].geography.version, 1)

        assert.strictEqual(result.recordset[0].geography.points.length, 2)
        assert.strictEqual(result.recordset[0].geography.points[0].lng, -122.360)
        assert.strictEqual(result.recordset[0].geography.points[0].lat, 47.656)
        assert.strictEqual(result.recordset[0].geography.points[1].lng, -122.343)
        assert.strictEqual(result.recordset[0].geography.points[1].lat, 47.656)

        // Backwards compatibility: Preserve flipped x/y.
        assert.strictEqual(result.recordset[0].geography.points[0].y, -122.360)
        assert.strictEqual(result.recordset[0].geography.points[0].x, 47.656)
        assert.strictEqual(result.recordset[0].geography.points[1].y, -122.343)
        assert.strictEqual(result.recordset[0].geography.points[1].x, 47.656)

        assert.strictEqual(result.recordset[0].geography.figures.length, 1)
        assert.strictEqual(result.recordset[0].geography.figures[0].attribute, 0x01)

        assert.strictEqual(result.recordset[0].geography.shapes.length, 1)
        assert.strictEqual(result.recordset[0].geography.shapes[0].type, 0x02)

        assert.strictEqual(result.recordset[0].geography.segments.length, 0)

        // GEOMETRY
        assert.strictEqual(result.recordset[0].geometry.srid, 0)
        assert.strictEqual(result.recordset[0].geometry.version, 1)

        assert.strictEqual(result.recordset[0].geometry.points.length, 3)
        assert.strictEqual(result.recordset[0].geometry.points[0].z, 10.3)
        assert.strictEqual(result.recordset[0].geometry.points[0].m, 12)
        assert.strictEqual(result.recordset[0].geometry.points[1].x, 20)
        assert.strictEqual(result.recordset[0].geometry.points[2].y, 180)
        assert(isNaN(result.recordset[0].geometry.points[2].z))
        assert(isNaN(result.recordset[0].geometry.points[2].m))

        assert.strictEqual(result.recordset[0].geometry.figures.length, 1)
        assert.strictEqual(result.recordset[0].geometry.figures[0].attribute, 0x01)

        assert.strictEqual(result.recordset[0].geometry.shapes.length, 1)
        assert.strictEqual(result.recordset[0].geometry.shapes[0].type, 0x02)

        assert.strictEqual(result.recordset[0].geometry.segments.length, 0)

        assert(result.recordset.columns.geography.type === sql.Geography)
        assert(result.recordset.columns.geometry.type === sql.Geometry)
        assert.strictEqual(result.recordset.columns.geography.udt.name, 'geography')
        assert.strictEqual(result.recordset.columns.geometry.udt.name, 'geometry')
      }).then(() =>
        new TestRequest().query('DECLARE @geo GEOGRAPHY = geography::Point(90, 180, 4326); SELECT @geo AS geo, @geo.Lat AS expectedLat, @geo.Long AS expectedLng')
      ).then(result => {
        // Our notion of lat and lng should agree with SQL Server's notion.
        const record = result.recordset[0]
        const parsedPoint = record.geo.points[0]
        assert.strictEqual(parsedPoint.lat, record.expectedLat)
        assert.strictEqual(parsedPoint.lng, record.expectedLng)

        // Backwards compatibility: Preserve flipped x/y.
        assert.strictEqual(parsedPoint.x, record.expectedLat)
        assert.strictEqual(parsedPoint.y, record.expectedLng)
      }).then(done, done)
    },

    'binary data' (done) {
      const sample = Buffer.from([0x00, 0x01, 0xe2, 0x40])

      const req = new TestRequest()
      req.input('in', sql.Binary, sample)
      req.input('in2', sql.Binary, null)
      req.input('in3', sql.VarBinary, sample)
      req.input('in4', sql.VarBinary, null)
      req.input('in5', sql.Image, sample)
      req.input('in6', sql.Image, null)
      req.output('out', sql.Binary(4))
      req.output('out2', sql.VarBinary)
      req.execute('__test5').then(result => {
        assert.deepStrictEqual(result.recordsets[0][0].bin, sample)
        assert.deepStrictEqual(result.recordsets[0][0].in, sample)
        assert.strictEqual(result.recordsets[0][0].in2, null)
        assert.deepStrictEqual(result.recordsets[0][0].in3, sample)
        assert.strictEqual(result.recordsets[0][0].in4, null)
        assert.deepStrictEqual(result.recordsets[0][0].in5, sample)
        assert.strictEqual(result.recordsets[0][0].in6, null)

        assert.deepStrictEqual(result.output.out, sample)
        assert.deepStrictEqual(result.output.out2, sample)

        done()
      }).catch(done)
    },

    'variant data' (done) {
      const req = new TestRequest()
      req.query('select cast(11.77 as sql_variant) as variant').then(result => {
        assert.strictEqual(result.recordset.length, 1)
        assert.strictEqual(result.recordset[0].variant, 11.77)

        done()
      }).catch(done)
    },

    'variant column type and value handler' (done) {
      const given = []
      sql.valueHandler.set(sql.TYPES.Variant, value => {
        given.push(value)
        return { variant: value }
      })
      new TestRequest().query('select cast(5 as sql_variant) as v').then(result => {
        assert.strictEqual(result.recordset.columns.v.type, sql.Variant, 'a sql_variant column should have the type sql.Variant')
        assert.deepStrictEqual(given, [5], 'the value handler for sql.Variant should be given the value')
        assert.deepStrictEqual(result.recordset[0].v, { variant: 5 }, 'the value should be the one the handler returns')
      }).finally(() => {
        sql.valueHandler.delete(sql.TYPES.Variant)
      }).then(() => done(), done)
    },

    'table with a variant column' (done) {
      const table = new sql.Table('#variant_column')
      table.create = true
      table.columns.add('v', sql.Variant, { nullable: true })
      // one batch, so that the temporary table is there for the statements after it
      new TestRequest().batch(`${table.declare()}; insert into #variant_column (v) values (cast(5 as sql_variant)); select v from #variant_column`).then(result => {
        assert.deepStrictEqual(result.recordset, [{ v: 5 }], 'the table should be created and hold the value')
      }).then(() => done(), done)
    },

    'stored procedure with one empty recordset' (done) {
      const req = new TestRequest()
      req.execute('__test2').then(result => {
        assert.strictEqual(result.returnValue, 11)
        assert.strictEqual(result.recordsets.length, 2)

        done()
      }).catch(done)
    },

    'stored procedure with duplicate output column names' (done) {
      const req = new TestRequest()
      req.arrayRowMode = true
      req.input('in', sql.Int, 1)
      req.input('in2', sql.Int, 2)
      req.output('out', sql.Int)
      req.output('out2', sql.Int)
      req.execute('__testDuplicateNames').then(result => {
        assert.strictEqual(result.returnValue, 12)
        assert.strictEqual(result.recordsets.length, 1)
        assert.ok(result.recordsets[0][0] instanceof Array)
        assert.strictEqual(result.recordsets[0][0][0], 1)
        assert.strictEqual(result.recordsets[0][0][1], 2)
        assert.strictEqual(result.recordsets[0].columns.length, 2)

        assert.strictEqual(result.output.out, 2)
        assert.strictEqual(result.output.out2, 1)

        done()
      }).catch(done)
    },

    'stored procedure with input/output column' (done) {
      const req = new TestRequest()
      req.arrayRowMode = true
      req.input('in', sql.Int, 1)
      req.output('out', sql.Int, 1)
      req.execute('__testInputOutputValue').then(result => {
        assert.strictEqual(result.output.out, 2)

        done()
      }).catch(done)
    },

    'stored procedure with an output initial value declared in any order' (done) {
      // the procedure gives a different answer for every way the three values could be
      // assigned, so it only returns 312 if each one reached its own parameter
      const orders = [['a', 'b', 'out'], ['out', 'a', 'b'], ['a', 'out', 'b']]
      const values = { a: 1, b: 2, out: 3 }
      orders.reduce((previous, order) => previous.then(() => {
        const req = new TestRequest()
        for (const name of order) {
          if (name === 'out') {
            req.output(name, sql.Int, values[name])
          } else {
            req.input(name, sql.Int, values[name])
          }
        }
        return req.execute('__testParameterOrder').then(result => {
          assert.strictEqual(result.output.out, 312, `declaring ${order.join(', ')} should give each parameter its own value`)
        })
      }), Promise.resolve()).then(() => done()).catch(done)
    },

    'empty query' (done) {
      const req = new TestRequest()
      req.query('').then(result => {
        assert.ok(!result.recordset)

        done()
      }).catch(done)
    },

    'query with no recordset' (done) {
      const req = new TestRequest()
      req.query('select * from sys.tables where name = \'______\'').then(result => {
        assert.strictEqual(result.recordset.length, 0)

        done()
      }).catch(done)
    },

    'query with one recordset' (done) {
      const req = new TestRequest()
      req.query('select \'asdf\' as text').then(result => {
        assert.strictEqual(result.recordset.length, 1)
        assert.strictEqual(result.recordset[0].text, 'asdf')

        done()
      }).catch(done)
    },

    'query with multiple recordsets' (done) {
      const req = new TestRequest()
      req.query('select 41 as test, 5 as num, 6 as num;select 999 as second').then(result => {
        assert.strictEqual(result.recordsets.length, 2)
        assert.strictEqual(result.recordsets[0].length, 1)
        assert.strictEqual(result.recordsets[0][0].test, 41)
        assert.strictEqual(result.recordsets[0][0].num.length, 2)
        assert.strictEqual(result.recordsets[0][0].num[0], 5)
        assert.strictEqual(result.recordsets[0][0].num[1], 6)
        assert.strictEqual(result.recordsets[1][0].second, 999)
        assert.strictEqual(result.recordsets[0].columns.test.type, sql.Int)

        done()
      }).catch(done)
    },

    'query with input parameters' (mode, done) {
      const buff = Buffer.from([0x00, 0x01, 0xe2, 0x40])

      const req = new sql.Request()
      req.input('id', 12)
      req.input('vch', sql.VarChar(300), 'asdf')
      req.input('vchm', sql.VarChar(sql.MAX), 'fdsa')
      req.input('vbin', buff)
      req[mode]('select @id as id, @vch as vch, @vchm as vchm, @vbin as vbin').then(result => {
        assert.strictEqual(result.recordset.length, 1)
        assert.strictEqual(result.recordset[0].id, 12)
        assert.strictEqual(result.recordset[0].vch, 'asdf')
        assert.strictEqual(result.recordset[0].vchm, 'fdsa')
        assert.deepStrictEqual(result.recordset[0].vbin, buff)

        done()
      }).catch(done)
    },

    'query with output parameters' (mode, done) {
      const req = new TestRequest()
      req.output('out', sql.VarChar)
      req[mode]('select @out = \'test\'').then(result => {
        assert.ok(!result.recordset)
        assert.strictEqual(result.output.out, 'test')

        done()
      }).catch(done)
    },

    'query with output parameters in array row mode and streams' (mode, done) {
      const run = async (arrayRowMode, stream) => {
        const req = new TestRequest()
        req.arrayRowMode = arrayRowMode
        req.stream = stream
        req.output('total', sql.Int)
        req.output('other', sql.Int)
        const recordsets = []
        const rows = []
        const errors = []
        req.on('recordset', columns => recordsets.push(columns))
        req.on('row', row => rows.push(row))
        req.on('error', err => errors.push(err))
        const result = await req[mode]('select 2 as n, 3 as n; set @total = 5')
        const label = `${arrayRowMode ? 'array' : 'object'} rows, ${stream ? 'streamed' : 'buffered'}`
        const row = arrayRowMode ? [2, 3] : { n: [2, 3] }

        assert.deepStrictEqual(errors, [], `${label}: the request should emit no errors`)
        assert.deepStrictEqual(result.output, { total: 5, other: null }, `${label}: the output parameters should be keyed by name`)
        if (stream) {
          assert.strictEqual(recordsets.length, 1, `${label}: only the result of the command should be streamed`)
          assert.deepStrictEqual(rows, [row], `${label}: only the row of the command should be streamed`)
        } else {
          assert.deepStrictEqual(result.recordsets, [[row]], `${label}: the output parameters should not be a result`)
        }
        if (arrayRowMode && mode === 'query') {
          assert.strictEqual(result.columns.length, 1, `${label}: the columns should be those of the result of the command only`)
        }
      }

      run(false, false)
        .then(() => run(true, false))
        .then(() => run(false, true))
        .then(() => run(true, true))
        .then(() => done(), done)
    },

    'query with output parameters and a command that ends before they are selected' (mode, done) {
      const run = async arrayRowMode => {
        const req = new TestRequest()
        req.arrayRowMode = arrayRowMode
        req.output('total', sql.Int)
        const result = await req[mode]('select 7 as a; set @total = 5; return')
        const label = arrayRowMode ? 'array rows' : 'object rows'
        assert.deepStrictEqual(result.recordsets, [[arrayRowMode ? [7] : { a: 7 }]], `${label}: the last result of the command should be kept`)
        // query() on tedious gets its output parameters from the server's response to the
        // statement it runs, so it has them; a batch gets them only from a SELECT that it adds
        if (mode === 'batch') {
          assert.deepStrictEqual(result.output, {}, `${label}: no output parameters should be reported, as they were not selected`)
        }
      }

      run(false)
        .then(() => run(true))
        .then(() => done(), done)
    },

    'query with output parameters and a result with a ___return___ column' (mode, done) {
      const run = async (arrayRowMode, stream) => {
        const req = new TestRequest()
        req.arrayRowMode = arrayRowMode
        req.stream = stream
        req.output('total', sql.Int)
        const recordsets = []
        const rows = []
        const errors = []
        req.on('recordset', columns => recordsets.push(columns))
        req.on('row', row => rows.push(row))
        req.on('error', err => errors.push(err))
        const result = await req[mode]('select 2 as [___return___], 3 as n; set @total = 5')
        const label = `${arrayRowMode ? 'array' : 'object'} rows, ${stream ? 'streamed' : 'buffered'}`
        const row = arrayRowMode ? [2, 3] : { ___return___: 2, n: 3 }

        assert.deepStrictEqual(errors, [], `${label}: the request should emit no errors`)
        assert.deepStrictEqual(result.output, { total: 5 }, `${label}: the output parameter should be reported`)
        if (stream) {
          assert.strictEqual(recordsets.length, 1, `${label}: the result of the command should be streamed`)
          assert.deepStrictEqual(rows, [row], `${label}: the row of the command should be streamed`)
        } else {
          assert.deepStrictEqual(result.recordsets, [[row]], `${label}: the result of the command should be kept`)
        }
      }

      run(false, false)
        .then(() => run(true, false))
        .then(() => run(false, true))
        .then(() => run(true, true))
        .then(() => done(), done)
    },

    'query with output parameters and a comment at the end of the command' (mode, done) {
      const req = new TestRequest()
      req.input('in', sql.Int, 4)
      req.output('total', sql.Int)
      req[mode]('select @in as a; set @total = @in + 1 -- note').then(result => {
        assert.deepStrictEqual(result.recordsets, [[{ a: 4 }]], 'the result of the command should be kept')
        assert.deepStrictEqual(result.output, { total: 5 }, 'the comment should not hide the output parameter')
        done()
      }).catch(done)
    },

    'query with duplicate parameters throws' (done) {
      const req = new TestRequest()
      try {
        req.input('in', sql.Int, null)
        req.output('in', sql.Int)
      } catch (err) {
        assert.ok(err)
        assert.strictEqual(err.code, 'EDUPEPARAM')
        done()
        return
      }
      assert.fail('failed to throw on duplicate paramter')
      done()
    },

    'query parameters can be replaced' (done) {
      const req = new TestRequest()
      req.input('in', sql.Int, null)
      req.replaceInput('in', sql.VarChar, 'test')
      req.output('out', sql.VarChar)
      req.replaceOutput('out', sql.Int)
      assert.strictEqual(req.parameters.in.type, sql.VarChar().type)
      assert.strictEqual(req.parameters.out.type, sql.Int().type)
      done()
    },

    'query with error' (done) {
      const req = new TestRequest()
      req.query('select * from notexistingtable', err => {
        assert.strictEqual(err instanceof sql.RequestError, true)

        assert.strictEqual(err.message, 'Invalid object name \'notexistingtable\'.')
        assert.strictEqual(err.code, 'EREQUEST')
        assert.strictEqual(err.number, 208)
        assert.strictEqual(err.lineNumber, 1)
        assert.strictEqual(err.class, 16)

        if (driver !== 'msnodesqlv8') {
          assert.strictEqual(err.state, 1)
        } else {
          // ODBC uses different SQLSTATE values
          // https://docs.microsoft.com/en-us/sql/odbc/reference/appendixes/appendix-a-odbc-error-codes
          assert.strictEqual(err.state, '42S02')
        }

        done()
      })
    },

    'query with multiple errors' (done) {
      const req = new TestRequest()
      req.query('select a;select b;', err => {
        assert.strictEqual(err instanceof sql.RequestError, true)
        assert.strictEqual(err.message, 'Invalid column name \'b\'.')
        assert.strictEqual(err.precedingErrors.length, 1)
        assert.strictEqual(err.precedingErrors[0] instanceof sql.RequestError, true)
        assert.strictEqual(err.precedingErrors[0].message, 'Invalid column name \'a\'.')

        done()
      })
    },

    // `mode` is 'execute', 'stream' or 'prepared statement'
    'execute with multiple errors' (mode, done) {
      // a procedure call that gets two errors from the server, which tedious 15+ calls the
      // request back with as one AggregateError
      const statement = 'raiserror(N\'first\', 16, 1); raiserror(N\'second\', 16, 1)'
      const execute = request => request.input('stmt', sql.NVarChar(sql.MAX), statement).execute('sp_executesql')
      const isLastOfTwo = err => {
        assert.ok(err instanceof sql.RequestError, `the request should fail with a RequestError, got ${err}`)
        assert.strictEqual(err.message, 'second', 'the error should be the last one from the server')
        assert.strictEqual(err.number, 50000, 'the error should be the one from the server')
        assert.deepStrictEqual(err.precedingErrors.map(e => e.message), ['first'], 'the error before it should precede it, once')
        return true
      }

      let run
      if (mode === 'stream') {
        run = new Promise((resolve, reject) => {
          const req = new sql.Request()
          req.stream = true
          const errors = []
          req.on('error', err => errors.push(err.message))
          req.on('done', () => {
            try {
              assert.deepStrictEqual(errors, ['first', 'second'], 'the stream should emit each error from the server once and in order')
              resolve()
            } catch (e) {
              reject(e)
            }
          })
          execute(req)
        })
      } else if (mode === 'prepared statement') {
        const ps = new sql.PreparedStatement()
        run = ps.prepare(statement)
          .then(() => assert.rejects(ps.execute({}), isLastOfTwo))
          .finally(() => ps.unprepare())
      } else {
        run = assert.rejects(execute(new sql.Request()), isLastOfTwo)
      }
      run.then(() => done(), done)
    },

    'query with an error that does not end the batch' (done) {
      const req = new TestRequest()
      req.query('raiserror(N\'Something went wrong\', 16, 1); select 1 as a', err => {
        assert.ok(err instanceof sql.RequestError, 'the query should fail')
        assert.strictEqual(err.message, 'Something went wrong', 'the error should be the one the batch raised')
        assert.strictEqual(err.number, 50000, 'the error should be the one the batch raised')

        done()
      })
    },

    'query with a constraint violation' (afterAResult, done) {
      const statements = [
        // the batch fails before it returns anything
        'declare @t table (id int primary key); insert into @t values (1), (1)'
      ]
      if (afterAResult) {
        // a statement after a result fails
        statements.push('declare @t table (id int primary key); insert into @t values (1); insert into @t values (1)')
      }
      statements.reduce((previous, statement) => previous.then(() => new TestRequest().query(statement).then(() => {
        throw new Error(`${statement} should fail`)
      }, err => {
        assert.ok(err instanceof sql.RequestError, `${statement} should fail with a RequestError`)
        assert.strictEqual(err.number, 2627, `${statement} should fail with the violation, not the statement's termination`)
      })), Promise.resolve()).then(() => done(), done)
    },

    'query with raiseerror' (done) {
      const notices = []
      const req = new TestRequest()
      req.on('info', notices.push.bind(notices))
      req.query("print 'Print'; raiserror(N'Notice', 10, 1); raiserror(15097,-1,-1); raiserror (15600,-1,-1, 'mysp');", err => {
        assert.strictEqual(err instanceof sql.RequestError, true)
        assert.strictEqual(err.message, 'An invalid parameter or option was specified for procedure \'mysp\'.')
        assert.strictEqual(err.precedingErrors.length, 1)
        assert.strictEqual(err.precedingErrors[0] instanceof sql.RequestError, true)
        assert.strictEqual(err.precedingErrors[0].message, 'The size associated with an extended property cannot be more than 7,500 bytes.')

        assert.strictEqual(notices.length, 2)
        assert.strictEqual(notices[0].message, 'Print')
        assert.strictEqual(notices[0].number, 0)
        assert.strictEqual(notices[0].state, 1)
        assert.strictEqual(notices[1].message, 'Notice')
        assert.strictEqual(notices[1].number, 50000)
        assert.strictEqual(notices[1].state, 1)

        done()
      })
    },

    'query with toReadableStream' (done) {
      const stream = new WritableStream()
      stream.on('finish', () => {
        assert.strictEqual(stream.cache.length, 1)
        assert.strictEqual(stream.cache[0].text, 'asdf')
        done()
      })
      stream.on('error', err => {
        done(err)
      })

      const req = new sql.Request()
      const readableStream = req.toReadableStream()
      readableStream.pipe(stream)
      req.query('select \'asdf\' as text')
    },

    'query with pipe' (done) {
      const stream = new WritableStream()
      stream.on('finish', () => {
        assert.strictEqual(stream.cache.length, 1)
        assert.strictEqual(stream.cache[0].text, 'asdf')
        done()
      })
      stream.on('error', err => {
        done(err)
      })

      const req = new sql.Request()
      req.query('select \'asdf\' as text')
      req.pipe(stream)
    },

    'query with pipe and back pressure' (done) {
      const req = new sql.Request()
      const rowCountLimit = 2000 // table has 32768 rows
      const expectedBegEachRowText = 'Lorem ipsum dolor sit amet, consectetur'
      let readRowCount = 0
      let transformReadCount = 0
      const blockingTransformStream = new stream.Transform({
        readableObjectMode: true,
        writableObjectMode: true,
        transform (row, encoding, cb) {
          transformReadCount += 1
          if (transformReadCount < rowCountLimit && transformReadCount % 1000 === 0) {
            // every 1k rows, block for a second to test back pressure but not at end
            setTimeout(() => {
              // check that we are paused
              assert(req._paused, 'request should be paused')
              cb(null, row)
            }, 1000)
          } else {
            // otherwise go right through
            cb(null, row)
          }
        }
      })
      const wstream = new WritableStream()
      wstream.on('finish', () => {
        assert.strictEqual(readRowCount, rowCountLimit)
        assert.strictEqual(transformReadCount, rowCountLimit)
        assert.strictEqual(wstream.cache.length, rowCountLimit)
        wstream.cache.forEach(({ text }, idx) =>
          assert(
            text.startsWith(expectedBegEachRowText),
            `row[${idx}] does not start with '${expectedBegEachRowText}' text:${text}`
          )
        )
        done()
      })
      wstream.on('error', (err) => {
        done(err)
      })

      req.on('row', () => {
        readRowCount += 1
      })
      req.query(`select top ${rowCountLimit} * from streaming order by text`)
      req.pipe(blockingTransformStream).pipe(wstream)
    },

    'query with pipe and back pressure across partial row batches' (done) {
      // msnodesqlv8 fetches rows 50 at a time, so each of these result sets ends with a short
      // batch, or a batch of one row, that the stream is paused part way through or at the end of
      const recordsets = [['a', 75], ['b', 51], ['c', 120]]
      const expected = recordsets.flatMap(([column, count]) => Array.from({ length: count }, (_, i) => `${column}=${i + 1}`))
      const rows = []
      // takes one row at a time, and more slowly than the driver fetches a batch, so the request
      // is paused throughout, including when a batch of one row arrives
      const wstream = new stream.Writable({
        objectMode: true,
        highWaterMark: 1,
        write (row, encoding, cb) {
          rows.push(Object.entries(row).map(([column, value]) => `${column}=${value}`).join())
          setTimeout(cb, 10)
        }
      })
      wstream.on('finish', () => {
        try {
          assert.deepStrictEqual(rows, expected, 'every row should arrive once, in order, under its own column')
          done()
        } catch (err) {
          done(err)
        }
      })
      wstream.on('error', done)

      const req = new sql.Request()
      req.query(recordsets.map(([column, count]) =>
        `select top (${count}) cast(row_number() over (order by object_id, column_id) as int) as ${column} from sys.all_columns order by object_id, column_id`
      ).join(';'))
      req.pipe(wstream)
    },

    'query with pipe and an error' (endsTheBatch, done) {
      // pipe() returns the destination, not the stream it puts in front of it, so the
      // destination is the only place a request's error can be handled
      const command = endsTheBatch
        ? 'select * from notexistingtable'
        // the rows after this error come once the destination has been destroyed
        : 'raiserror(N\'Something went wrong\', 16, 1); select \'asdf\' as text'
      const pool = new sql.Request().parent
      const before = pool.pool.numUsed()
      const errors = []

      const destination = new WritableStream()
      destination.on('error', err => errors.push(err))

      const req = new sql.Request()
      req.on('done', () => {
        setImmediate(() => {
          try {
            assert.strictEqual(errors.length, 1, 'the destination should be sent the request\'s error once')
            assert.ok(errors[0] instanceof sql.RequestError, `the destination's error should be a RequestError, got ${errors[0].constructor.name}`)
            assert.strictEqual(destination.errored, errors[0], 'the destination should be destroyed with the request\'s error')
            assert.deepStrictEqual(destination.cache, [], 'the rows after the error should be dropped')
            assert.strictEqual(pool.pool.numUsed(), before, 'the pool should have every connection back')
            done()
          } catch (e) {
            done(e)
          }
        })
      })
      req.pipe(destination)
      req.query(command)
    },

    'query with toReadableStream and a failing destination' (done) {
      const pool = new sql.Request().parent
      const before = pool.pool.numUsed()
      const failure = new Error('the destination failed')
      let pipelineError = null
      let written = 0

      const destination = new stream.Writable({
        objectMode: true,
        highWaterMark: 1,
        write (row, encoding, callback) {
          // fail once the request has filled the stream and been paused
          callback(++written === 20 ? failure : null)
        }
      })

      const req = new sql.Request()
      req.on('done', () => {
        setImmediate(() => {
          try {
            assert.strictEqual(pipelineError, failure, 'the pipeline should fail with the destination\'s error')
            assert.strictEqual(pool.pool.numUsed(), before, 'the pool should have every connection back')
            done()
          } catch (e) {
            done(e)
          }
        })
      })
      stream.pipeline(req.toReadableStream(), destination, err => {
        pipelineError = err
      })
      req.query('select top 2000 * from streaming')
    },

    'query with pipe and a failing destination' (done) {
      const pool = new sql.Request().parent
      const before = pool.pool.numUsed()
      const failure = new Error('the destination failed')
      const errors = []
      let heldBackAtFailure = null
      let written = 0

      const req = new sql.Request()
      const destination = new stream.Writable({
        objectMode: true,
        highWaterMark: 1,
        write (row, encoding, callback) {
          // slow enough for the stream to fill and hold the request back, then fail
          setTimeout(() => {
            if (++written === 20) {
              heldBackAtFailure = req.paused
              return callback(failure)
            }
            callback()
          }, 1)
        }
      })
      destination.on('error', err => errors.push(err))

      req.on('done', () => {
        setImmediate(() => {
          try {
            assert.strictEqual(heldBackAtFailure, true, 'the request should be held back by the full stream when the destination fails')
            assert.deepStrictEqual(errors, [failure], 'the destination should report its own failure')
            assert.strictEqual(pool.pool.numUsed(), before, 'the pool should have every connection back')
            done()
          } catch (e) {
            done(e)
          }
        })
      })
      req.pipe(destination)
      req.query('select top 2000 * from streaming')
    },

    'query with pipe into a destination that is already destroyed' (done) {
      const pool = new sql.Request().parent
      const before = pool.pool.numUsed()

      const destination = new stream.Writable({
        objectMode: true,
        write (row, encoding, callback) {
          callback()
        }
      })
      destination.destroy()

      const req = new sql.Request()
      req.on('done', () => {
        setImmediate(() => {
          try {
            assert.strictEqual(pool.pool.numUsed(), before, 'the pool should have every connection back')
            done()
          } catch (e) {
            done(e)
          }
        })
      })
      req.pipe(destination)
      req.query('select top 2000 * from streaming')
    },

    'query with duplicate output column names' (done) {
      const req = new TestRequest()
      req.arrayRowMode = true
      req.query('select \'asdf\' as name, \'jkl\' as name').then(result => {
        assert.strictEqual(result.recordset.length, 1)
        assert.ok(result.recordset[0] instanceof Array)
        assert.strictEqual(result.recordset[0][0], 'asdf')
        assert.strictEqual(result.recordset[0][1], 'jkl')
        done()
      }).catch(done)
    },

    'duplicate output column names with NULL values' (method, done) {
      const run = async (first, second) => {
        const req = new TestRequest()
        req.input('in', sql.Int, first)
        req.input('in2', sql.Int, second)
        const command = method === 'execute' ? '__testDuplicateNames' : 'select @in as in_value, @in2 as in_value'
        const { recordset } = await req[method](command)
        assert.deepStrictEqual(recordset[0], { in_value: [first, second] }, `${first} and ${second} should both be kept, in query order`)
      }
      run(null, 2)
        .then(() => run(1, null))
        .then(() => run(null, null))
        .then(() => done(), done)
    },

    'batch' (done, stream) {
      const req = new TestRequest()
      req.batch('select 1 as num;select \'asdf\' as text').then(result => {
        assert.strictEqual(result.recordsets[0][0].num, 1)
        assert.strictEqual(result.recordsets[1][0].text, 'asdf')

        done()
      }).catch(done)
    },

    'batch with output parameters and sql error' (done) {
      const req = new TestRequest()
      req.output('out', sql.Int)
      req.batch('select * from notexistingtable').then(() => {
        done(new Error('expected batch to reject with sql error'))
      }).catch(err => {
        try {
          assert.ok(err instanceof sql.RequestError, `expected RequestError, got ${err && err.constructor.name}: ${err && err.message}`)
          assert.strictEqual(err.code, 'EREQUEST')
          done()
        } catch (assertionError) {
          done(assertionError)
        }
      })
    },

    'create procedure batch' (done) {
      let req = new TestRequest()
      req.batch('create procedure #temporary as select 1 as num').then(result => {
        assert.ok(!result.recordset)

        req = new TestRequest()
        req.batch('exec #temporary').then(result => {
          assert.strictEqual(result.recordset[0].num, 1)

          req = new TestRequest()
          req.batch('exec #temporary;exec #temporary;exec #temporary').then(result => {
            assert.strictEqual(result.recordsets[0][0].num, 1)
            assert.strictEqual(result.recordsets[1][0].num, 1)
            assert.strictEqual(result.recordsets[2][0].num, 1)

            done()
          }).catch(done)
        }).catch(done)
      }).catch(done)
    },

    'bulk load' (name, done) {
      const t = new sql.Table(name)
      t.create = true
      t.columns.add('a', sql.Int, { nullable: false })
      t.columns.add('b', sql.VarChar(50), { nullable: true })
      t.rows.add(777, 'asdf')
      t.rows.add(453)
      t.rows.add(4535434)
      t.rows.add(12, 'XCXCDCDSCDSC')
      t.rows.add(1)
      t.rows.add(7278, '4524254')

      let req = new TestRequest()
      req.bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 6)

        req = new sql.Request()
        req.batch(`select * from ${name}`).then(result => {
          assert.strictEqual(result.recordset[0].a, 777)
          assert.strictEqual(result.recordset[0].b, 'asdf')

          done()
        }).catch(done)
      }).catch(done)
    },

    'rejects parameter names that escape the identifier' (done) {
      const payloads = [
        'a b', "a'b", 'a--b', 'a/*b', 'a\tb', 'a\nb', 'a\rb', 'a;b', 'a=b', 'a[b', 'a]b',
        'a=1;drop\ttable\tdbo.canary;declare\t@q\tint;select\t@q'
      ]

      for (const name of payloads) {
        try {
          new sql.Request().input(name, sql.Int, 1)
          return done(new Error(`input() should reject ${JSON.stringify(name)}`))
        } catch (err) {
          if (err.code !== 'EINJECT') return done(new Error(`input() should reject ${JSON.stringify(name)} with EINJECT, got ${err.code}`))
        }
        try {
          new sql.Request().output(name, sql.Int)
          return done(new Error(`output() should reject ${JSON.stringify(name)}`))
        } catch (err) {
          if (err.code !== 'EINJECT') return done(new Error(`output() should reject ${JSON.stringify(name)} with EINJECT, got ${err.code}`))
        }
      }

      // the connection must be unaffected by the rejections
      new sql.Request().query('select 1 as v').then(result => {
        assert.strictEqual(result.recordset[0].v, 1, 'the connection should still be usable after a rejected name')
        done()
      }).catch(done)
    },

    'accepts parameter names that produce working SQL' (method, done) {
      // names verified to work against SQL Server; the guard must not reject them
      const names = ['param1', '_a', '0', '1', '2fa_code', 'a$b', '$x', 'náme', '用户', '@foo', '#tmp']

      const next = (i) => {
        if (i >= names.length) return done()
        const name = names[i]
        const req = new sql.Request()
        req.input(name, sql.Int, 7)
        req[method](`select @${name} as v`).then(result => {
          assert.strictEqual(result.recordset[0].v, 7, `${JSON.stringify(name)} should round-trip through ${method}()`)
          next(i + 1)
        }).catch(err => done(new Error(`${JSON.stringify(name)} should be accepted by ${method}(): ${err.message}`)))
      }

      next(0)
    },

    'prepared statement rejects a declaration it cannot build' (done) {
      // prepare() builds the sp_prepare parameter declaration with a connection already
      // borrowed, so a rejected type size has to come back through the path that releases
      // it — otherwise the borrow is stranded and the pool drains one prepare() at a time
      const ps = new sql.PreparedStatement()
      ps.input('p', sql.VarChar('8000); create table dbo.ps_decl_canary (a int); --'))

      const pool = ps.parent
      const free = () => pool.pool.numFree()
      let before

      new sql.Request().query("if object_id('dbo.ps_decl_canary') is not null drop table dbo.ps_decl_canary")
        .then(() => { before = free() })
        .then(() => ps.prepare('select 1 as v'))
        .then(() => done(new Error('prepare() should reject a declaration it cannot build')), err => {
          // assert the release FIRST: a follow-up query can borrow a fresh connection and
          // restore the free count, which would hide a leak. numUsed() cannot be masked that way
          try {
            assert.strictEqual(pool.pool.numUsed(), 0, 'the borrowed connection should have been released')
            assert.strictEqual(free(), before, 'the borrowed connection should have gone back to the pool')
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
            assert.ok(err instanceof sql.PreparedStatementError, 'the rejection should be a PreparedStatementError')
            assert.strictEqual(ps.prepared, false, 'the statement should not be marked prepared')
          } catch (e) {
            return done(e)
          }
          new sql.Request().query("select object_id('dbo.ps_decl_canary') as oid").then(result => {
            assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
            return new sql.Request().query('select 1 as v').then(r => {
              assert.strictEqual(r.recordset[0].v, 1, 'the pool should still serve requests')
              done()
            })
          }).catch(done)
        })
    },

    'prepared statement rejects parameter names that escape the identifier' (done) {
      const ps = new sql.PreparedStatement()
      for (const name of ['a b', 'a;b', 'a\tb', 'a]b']) {
        try {
          ps.input(name, sql.Int)
          return done(new Error(`input() should reject ${JSON.stringify(name)}`))
        } catch (err) {
          if (err.code !== 'EINJECT') return done(new Error(`input() should reject ${JSON.stringify(name)} with EINJECT, got ${err.code}`))
        }
        try {
          ps.output(name, sql.Int)
          return done(new Error(`output() should reject ${JSON.stringify(name)}`))
        } catch (err) {
          if (err.code !== 'EINJECT') return done(new Error(`output() should reject ${JSON.stringify(name)} with EINJECT, got ${err.code}`))
        }
      }
      done()
    },

    'rejects an unsafe type size without throwing on its own tick' (done) {
      // the declaration is built inside a callback the driver dispatches separately, so a
      // rejected size has to come back through the request, not escape as an exception
      const req = new TestRequest()
      req.input('p', sql.VarChar('8000); create table dbo.tick_canary (a int); --'), 'x')

      const pool = req.parent
      const listeners = () => {
        const connection = pool.pool.free.length ? pool.pool.free[0].resource : null
        // only the tedious driver attaches listeners to the connection itself; msnodesqlv8's
        // pooled resource is not an EventEmitter, so there is nothing to count there
        return connection && typeof connection.listenerCount === 'function'
          ? ['error', 'errorMessage', 'infoMessage'].map(e => connection.listenerCount(e))
          : null
      }
      let before

      new sql.Request().query("if object_id('dbo.tick_canary') is not null drop table dbo.tick_canary")
        .then(() => { before = listeners() })
        .then(() => req.batch('select @p as v'))
        .then(() => done(new Error('batch() should reject an unsafe length')), err => {
          // the canary first: if the statement ran, say so, rather than reporting whichever
          // error code came back from a server that has just executed the injection
          new sql.Request().query("select object_id('dbo.tick_canary') as oid").then(result => {
            assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
            assert.ok(err instanceof sql.RequestError, 'the rejection should be a RequestError')
            assert.deepStrictEqual(listeners(), before, 'giving up here should leave the connection as it was found')
            done()
          }).catch(done)
        })
    },

    'leaves no listeners on the connection when a request is abandoned' (done) {
      // the request attaches three listeners to the connection before it is sent; giving
      // up after that has to take them off again, or they fire for the next borrower
      const req = new TestRequest()
      const pool = req.parent
      const connectionOf = () => (pool.pool.free.length ? pool.pool.free[0].resource : null)

      new sql.Request().query('select 1 as v').then(() => {
        const connection = connectionOf()
        if (!connection) return done(new Error('expected an idle connection to inspect'))
        const before = ['error', 'errorMessage', 'infoMessage'].map(e => connection.listenerCount(e))

        // a value the type cannot accept: the request gives up after the listeners are
        // attached but before anything is sent, which is the path being tested
        const reject = () => new sql.Request()
          .input('p', sql.Int, {})
          .batch('select @p as v')
          .then(() => { throw new Error('batch() should reject an invalid value') }, () => {})

        reject().then(reject).then(reject).then(() => {
          const after = ['error', 'errorMessage', 'infoMessage'].map(e => connection.listenerCount(e))
          assert.deepStrictEqual(after, before, 'abandoning a request should leave the connection as it was found')
          done()
        }).catch(done)
      }).catch(done)
    },

    'does not keep a connection when a parameter value cannot be converted' (mode, done) {
      // a value with no prototype has nothing to convert it with, on either driver: the
      // request has to fail with a parameter error and leave the pool as it found it
      const pool = new sql.Request().parent
      const borrowed = () => pool.pool.numUsed()
      const before = borrowed()

      const req = new sql.Request()
      req.input('in', sql.Int, Object.create(null))
      const run = mode === 'execute' ? req.execute('__testInputOutputValue') : req[mode]('select @in as v')
      run.then(() => {
        throw new Error(`${mode}() should reject a value the type cannot convert`)
      }, err => {
        assert.ok(err instanceof sql.RequestError, `the rejection should be a RequestError, got ${err.constructor.name}: ${err.message}`)
        assert.strictEqual(err.code, 'EPARAM', `the rejection should carry the parameter error code, got ${err.code}`)
        assert.strictEqual(err.number, undefined, 'an error that did not come from SQL Server should have no error number')
        assert.strictEqual(borrowed(), before, 'the pool should have every connection back')
      }).then(done, done)
    },

    'does not keep a connection when converting a parameter value throws something other than an Error' (done) {
      // what a conversion throws is user code's choice: a Symbol cannot even be put into a
      // message implicitly, and the request still has to settle with a parameter error
      const pool = new sql.Request().parent
      const borrowed = () => pool.pool.numUsed()
      const before = borrowed()

      const value = { toString () { throw Symbol('boom') } }
      new sql.Request().input('in', sql.NVarChar, value).query('select @in as v').then(() => {
        throw new Error('query() should reject a value whose conversion throws')
      }, err => {
        assert.ok(err instanceof sql.RequestError, `the rejection should be a RequestError, got ${err && err.constructor && err.constructor.name}`)
        assert.strictEqual(err.code, 'EPARAM', `the rejection should carry the parameter error code, got ${err.code}`)
        assert.strictEqual(borrowed(), before, 'the pool should have every connection back')
      }).then(done, done)
    },

    'does not hold up a transaction when a parameter value cannot be converted' (done) {
      // the same inside a transaction, which hands its connection to a request on a later
      // tick: the request has to fail and leave the transaction free for the next one
      const tran = new TestTransaction()
      tran.begin().then(() => {
        return new sql.Request(tran).input('in', sql.Int, Object.create(null)).query('select @in as v').then(() => {
          throw new Error('query() should reject a value the type cannot convert')
        }, err => {
          assert.strictEqual(err.code, 'EPARAM', `the rejection should carry the parameter error code, got ${err.code}`)
          return new sql.Request(tran).query('select 1 as v')
        })
      }).then(result => {
        assert.strictEqual(result.recordset[0].v, 1, 'the transaction should still run requests')
        return tran.rollback()
      }).then(() => done(), err => tran.rollback().then(() => done(err), () => done(err)))
    },

    'does not hold up a prepared statement when a parameter value cannot be converted' (done) {
      // a prepared statement hands its connection over on a later tick too, and its values
      // only arrive with each execution
      const ps = new TestPreparedStatement()
      ps.input('in', sql.Int)
      ps.prepare('select @in as v').then(() => {
        return ps.execute({ in: Object.create(null) }).then(() => {
          throw new Error('execute() should reject a value the type cannot convert')
        }, err => {
          assert.strictEqual(err.code, 'EPARAM', `the rejection should carry the parameter error code, got ${err.code}`)
          return ps.execute({ in: 1 })
        })
      }).then(result => {
        assert.strictEqual(result.recordset[0].v, 1, 'the prepared statement should still execute')
        return ps.unprepare()
      }).then(() => done(), err => ps.unprepare().then(() => done(err), () => done(err)))
    },

    'bulk load releases the connection when the driver rejects its options' (name, done) {
      // tedious validates the bulk options inside newBulkLoad and throws for a bad `order`
      // direction, with a connection already borrowed; the borrow has to be given back
      const t = new sql.Table(name)
      t.create = false
      t.columns.add('a', sql.Int, { nullable: true })
      t.rows.add(1)

      const req = new TestRequest()
      const pool = req.parent
      const free = () => pool.pool.numFree()
      const before = free()

      req.bulk(t, { order: { a: 'NOT_A_DIRECTION' } }).then(() => {
        done(new Error('bulk() should reject an invalid ordering direction'))
      }, err => {
        try {
          assert.strictEqual(err.code, 'EREQUEST', `the rejection should be a request error, got ${err.code}`)
          assert.strictEqual(free(), before, 'the borrowed connection should have gone back to the pool')
        } catch (e) {
          return done(e)
        }
        done()
      })
    },

    'bulk load rejects an unsafe ordering key' (name, done) {
      // the driver writes these into `insert bulk ... WITH (ORDER (<key> <direction>))`
      // unquoted, so a key that closes the clause takes over the load's options
      const t = new sql.Table(name)
      t.create = false
      t.columns.add('a', sql.Int, { nullable: true })
      t.rows.add(1)

      new TestRequest().bulk(t, { order: { 'a ASC), FIRE_TRIGGERS, KEEP_NULLS) --': 'ASC' } })
        .then(() => done(new Error('bulk() should reject an ordering key that escapes the clause')), err => {
          try {
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
          } catch (e) {
            return done(e)
          }
          done()
        })
    },

    'bulk load accepts a quoted ordering key' (name, done) {
      // brackets are how a spaced name is written in that position, so they must not be refused.
      // create the table, or the load fails for a missing table and proves nothing.
      const t = new sql.Table(name)
      t.create = true
      t.columns.add('a', sql.Int, { nullable: true })
      t.rows.add(1)

      new sql.Request().query(`if object_id('${name}') is not null drop table ${name}`).then(() => {
        return new TestRequest().bulk(t, { order: { '[a]': 'ASC' } })
      }).then(result => {
        assert.strictEqual(result.rowsAffected, 1, 'the load should insert its row')
        done()
      }, done)
    },

    'rejects a stored procedure name that escapes the exec' (done) {
      // msnodesqlv8 builds `exec @___return___ = <name>` as SQL text; tedious sends the name
      // as a bound RPC and could not be injected through it. Both reject it, so the same name
      // behaves the same way whichever driver is in use.
      const req = new TestRequest()
      const pool = req.parent
      const listeners = () => {
        const connection = pool.pool.free.length ? pool.pool.free[0].resource : null
        // only the tedious driver attaches listeners to the connection itself; msnodesqlv8's
        // pooled resource is not an EventEmitter, so there is nothing to count there
        return connection && typeof connection.listenerCount === 'function'
          ? ['error', 'errorMessage', 'infoMessage'].map(e => connection.listenerCount(e))
          : null
      }
      let before

      new sql.Request().query("if object_id('dbo.proc_canary') is not null drop table dbo.proc_canary")
        .then(() => { before = listeners() })
        .then(() => req.execute('dbo.__test2; create table dbo.proc_canary (a int); --'))
        .then(() => done(new Error('execute() should reject a procedure name that escapes the exec')), err => {
          new sql.Request().query("select object_id('dbo.proc_canary') as oid").then(result => {
            assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
            assert.ok(err instanceof sql.RequestError, 'the rejection should be a RequestError')
            assert.deepStrictEqual(listeners(), before, 'giving up here should leave the connection as it was found')
            done()
          }).catch(done)
        })
    },

    'accepts a qualified stored procedure name' (done) {
      // the check must not refuse the quoted and schema-qualified forms the server accepts
      new TestRequest().execute('[dbo].[__test2]').then(result => {
        assert.strictEqual(result.returnValue, 11, 'a bracket-quoted procedure name should still run')
        done()
      }).catch(done)
    },

    'rejects an unsafe type size in a non-batch query' (done) {
      // query() does not build the declaration itself: tedious writes these into the
      // sp_executesql parameter list, so the size is checked where it is handed over
      const req = new TestRequest()
      req.input('p', sql.VarChar('8000); create table dbo.query_canary (a int); --'), 'x')

      new sql.Request().query("if object_id('dbo.query_canary') is not null drop table dbo.query_canary")
        .then(() => req.query('select @p as v'))
        .then(() => done(new Error('query() should reject an unsafe length')), err => {
          new sql.Request().query("select object_id('dbo.query_canary') as oid").then(result => {
            assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
            done()
          }).catch(done)
        })
    },

    'rejects an unsafe type size on an output parameter' (done) {
      // output parameters go through addOutputParameter, a separate guard from the input one
      const req = new TestRequest()
      req.output('p', sql.VarChar('8000); create table dbo.outsize_canary (a int); --'))

      new sql.Request().query("if object_id('dbo.outsize_canary') is not null drop table dbo.outsize_canary")
        .then(() => req.query('select @p as v'))
        .then(() => done(new Error('query() should reject an unsafe length on an output parameter')), err => {
          new sql.Request().query("select object_id('dbo.outsize_canary') as oid").then(result => {
            assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
            done()
          }).catch(done)
        })
    },

    'rejects an unsafe type size in a stored procedure call' (done) {
      const req = new TestRequest()
      req.input('p', sql.VarChar('8000); create table dbo.exec_canary (a int); --'), 'x')

      new sql.Request().query("if object_id('dbo.exec_canary') is not null drop table dbo.exec_canary")
        .then(() => req.execute('__test2'))
        .then(() => done(new Error('execute() should reject an unsafe length')), err => {
          new sql.Request().query("select object_id('dbo.exec_canary') as oid").then(result => {
            assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
            done()
          }).catch(done)
        })
    },

    'bulk load rejects unsafe column size metadata' (name, done) {
      // with create off, Table#declare never runs, so the driver's own `insert bulk`
      // statement is the only place the size is emitted
      const t = new sql.Table(name)
      t.create = false
      t.columns.add('a', sql.Decimal(18, 0), { nullable: true })
      t.columns[0].precision = '18, 0)) ; create table dbo.bulk_size_canary (a int) -- '
      t.rows.add(1)

      new sql.Request().query("if object_id('dbo.bulk_size_canary') is not null drop table dbo.bulk_size_canary")
        .then(() => new TestRequest().bulk(t))
        .then(() => done(new Error('bulk() should reject an unsafe precision')), err => {
          new sql.Request().query("select object_id('dbo.bulk_size_canary') as oid").then(result => {
            assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
            assert.strictEqual(err.code, 'EINJECT', `the rejection should carry the identifier error code, got ${err.code}`)
            done()
          }).catch(done)
        })
    },

    'rejects a table-valued parameter type name that escapes the declaration' (done) {
      const payload = 'int; create table dbo.tvp_canary (a int); --'
      const table = new sql.Table('dbo.tvp_arg')
      table.columns.add('a', sql.Int, { nullable: true })
      table.rows.add(1)

      // set after construction, so the check has to be where the SQL is built rather than
      // in the factory
      const type = sql.TVP('dbo.Legit')
      type.tvpType = payload

      new sql.Request().query("if object_id('dbo.tvp_canary') is not null drop table dbo.tvp_canary").then(() => {
        return new sql.Request().input('p', type, table).batch('select 1 as v')
      }).then(() => {
        done(new Error('batch() should reject an unsafe type name'))
      }).catch(err => {
        try {
          assert.strictEqual(err.code, 'EINJECT', 'the rejection should carry the identifier error code')
        } catch (e) {
          return done(e)
        }
        new sql.Request().query("select object_id('dbo.tvp_canary') as oid").then(result => {
          assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have run')
          done()
        }).catch(done)
      })
    },

    'bulk load into an existing table rejects an unsafe column name' (name, done) {
      // With create off, Table#declare is never called, so the driver's own column check
      // is the only thing between the name and the `insert bulk` statement. The name is
      // read once before a connection is borrowed and again when the statement is built,
      // so it only becomes unsafe on the second read. Both drivers check the name where
      // they use it, so both reject this, whether or not the name would have reached SQL.
      const t = new sql.Table(name)
      t.columns.add('a', sql.Int, { nullable: true })
      t.rows.add(1)

      const col = t.columns[0]
      const original = col.name
      let reads = 0
      Object.defineProperty(col, 'name', {
        get () { reads += 1; return reads <= 1 ? original : 'a] int) with (fire_triggers) --' },
        configurable: true
      })

      new TestRequest().bulk(t).then(() => {
        done(new Error('bulk() should reject an unsafe column name without create'))
      }).catch(err => {
        try {
          assert.strictEqual(err.code, 'EINJECT', 'the rejection should carry the identifier error code')
        } catch (e) {
          return done(e)
        }
        done()
      })
    },

    'bulk load rejects unsafe column names without leaking a connection' (name, done) {
      const t = new sql.Table(name)
      t.create = true
      // pushed directly, so the name reaches the point where SQL is built
      t.columns.push({ name: 'a] int); select 1; --', type: sql.Int().type, nullable: true })
      t.rows.add(1)

      const req = new TestRequest()
      const pool = req.parent
      // the table is the thing the injected DDL would create, so start from a known state
      new sql.Request().query(`if object_id('${name}') is not null drop table ${name}`).then(() => req.bulk(t)).then(() => {
        done(new Error('bulk() should reject an unsafe column name'))
      }).catch(err => {
        try {
          assert.strictEqual(err.code, 'EINJECT', 'the rejection should carry the identifier error code')
          assert.match(err.message, /Invalid column name/, 'the rejection should come from the column name check')
          assert.strictEqual(pool.pool.numUsed(), 0, 'a rejected bulk should leave no connection borrowed')
        } catch (e) {
          return done(e)
        }
        // the injected statement must not have run, and the pool must still work
        new sql.Request().query(`select object_id('${name}') as oid, 1 as v`).then(result => {
          assert.strictEqual(result.recordset[0].oid, null, 'the injected DDL should not have created the table')
          assert.strictEqual(result.recordset[0].v, 1, 'the pool should still serve queries afterwards')
          done()
        }).catch(done)
      })
    },

    'bulk load releases the connection when a column name changes after the check' (name, done) {
      const t = new sql.Table(name)
      t.create = true
      t.columns.add('a', sql.Int, { nullable: true })
      t.rows.add(1)

      // the name is read once when it is checked and again when the SQL is built; a value
      // that changes in between must not strand the borrowed connection
      const col = t.columns[0]
      const original = col.name
      let reads = 0
      Object.defineProperty(col, 'name', {
        get () { reads += 1; return reads <= 1 ? original : 'a] int); select 1; --' },
        configurable: true
      })

      const req = new TestRequest()
      const pool = req.parent
      req.bulk(t).then(() => {
        done(new Error('bulk() should reject a column name that became unsafe'))
      }).catch(err => {
        try {
          assert.strictEqual(err.code, 'EINJECT', 'the rejection should carry the identifier error code')
          assert.strictEqual(pool.pool.numUsed(), 0, 'the borrowed connection should have been released')
        } catch (e) {
          return done(e)
        }
        new sql.Request().query('select 1 as v').then(result => {
          assert.strictEqual(result.recordset[0].v, 1, 'the pool should still serve queries afterwards')
          done()
        }).catch(done)
      })
    },

    'bulk load releases the connection when the table lookup fails' (name, done) {
      // without create, the table is looked up on the borrowed connection before any row is
      // sent. A database that does not exist makes that lookup fail outright, rather than
      // find no table, and the borrow has to come back with the error. The name is used by
      // no other test, so nothing the driver remembers about it can reach another load.
      const t = new sql.Table(`notexistingdb.dbo.${name}`)
      t.create = false
      t.columns.add('a', sql.Int, { nullable: true })
      t.rows.add(1)

      const req = new TestRequest()
      const pool = req.parent
      const free = () => pool.pool.numFree()
      const before = free()

      req.bulk(t).then(() => {
        done(new Error('bulk() should reject a table in a database that does not exist'))
      }, err => {
        try {
          assert.strictEqual(pool.pool.numUsed(), 0, 'the borrowed connection should have been released')
          assert.strictEqual(free(), before, 'the borrowed connection should have gone back to the pool')
          assert.ok(err instanceof sql.RequestError, 'the rejection should be a RequestError')
          assert.strictEqual(err.code, 'EREQUEST', `the rejection should be a request error, got ${err.code}`)
        } catch (e) {
          return done(e)
        }
        new sql.Request().query('select 1 as v').then(result => {
          assert.strictEqual(result.recordset[0].v, 1, 'the pool should still serve queries afterwards')
          done()
        }).catch(done)
      })
    },

    'bulk load into a table that does not exist' (name, done) {
      // the server sends more than one error for this, which tedious 15+ calls the bulk load
      // back with as one AggregateError
      const t = new sql.Table(name)
      t.create = false
      t.columns.add('a', sql.Int, { nullable: true })
      t.rows.add(1)

      assert.rejects(new TestRequest().bulk(t), err => {
        assert.ok(err instanceof sql.RequestError, `the bulk load should fail with a RequestError, got ${err}`)
        assert.strictEqual(err.message, `Invalid object name '${name}'.`, 'the error should be the one from the server')
        assert.strictEqual(err.number, 208, 'the error should be the one from the server')
        return true
      }).then(() => done(), done)
    },

    'bulk load with varchar-max field' (name, done) {
      const t = new sql.Table(name)
      t.create = true
      t.columns.add('a', sql.NVarChar, {
        length: Infinity
      })

      t.rows.add('JP1016')
      let req = new TestRequest()
      req.bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 1)

        req = new sql.Request()
        req.batch(`select * from ${name}`).then(result => {
          assert.strictEqual(result.recordset[0].a, 'JP1016')
          done()
        }).catch(done)
      }).catch(done)
    },

    'bulk converts dates' (done) {
      const t = new sql.Table('#bulkconverts')
      t.create = true
      t.columns.add('a', sql.Int, {
        nullable: false
      })
      t.columns.add('b', sql.DateTime2, {
        nullable: true
      })
      t.columns.add('c', sql.Date, {
        nullable: true
      })
      t.rows.add(1, new Date('2019-03-12T11:06:59.000Z'), new Date('2019-03-13'))
      t.rows.add(2, '2019-03-12T11:06:59.000Z', '2019-03-13T00:00:00.000Z')
      t.rows.add(3, 1552388819000, 1552499543000)

      let req = new TestRequest()
      req.bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 3)

        req = new sql.Request()
        return req.batch('select * from #bulkconverts').then(result => {
          assert.strictEqual(result.recordset.length, 3)
          for (let i = 0; i < result.recordset.length; i++) {
            assert.strictEqual(result.recordset[i].b.toISOString(), '2019-03-12T11:06:59.000Z')
            assert.strictEqual(result.recordset[i].c.toISOString(), '2019-03-13T00:00:00.000Z')
          }

          done()
        })
      }).catch(done)
    },

    'bulk insert with length option as string other than max throws' (name, done) {
      const req = new TestRequest()
      const table = new sql.Table(name)
      table.create = true
      table.columns.add('name', sql.NVarChar, {
        length: 'random'
      })

      table.rows.add(table.rows, ['JP1016'])
      req.bulk(table).then(() => {
        assert.fail('it should throw error while insertion length with non-supported values')
        done()
      }).catch(err => {
        assert.strictEqual(err.message, "Incorrect syntax near 'random'.")
        assert.strictEqual(err.code, 'EREQUEST')
        assert.strictEqual(err.name, 'RequestError')
        done()
      }).catch(done)
    },

    'bulk insert of a value that is not a string into a string column throws' (name, done) {
      const req = new TestRequest()
      const table = new sql.Table(name)
      table.create = true
      table.columns.add('name', sql.NVarChar(50))

      table.rows.add(['JP1016'])
      req.bulk(table).then(() => {
        assert.fail('bulk() should reject a value that is not a string')
      }).catch(err => {
        // tedious 20.4.1 and later report the column and row, and keep the validation error as
        // the cause; earlier versions report the validation error itself
        const validation = err.originalError && err.originalError.cause ? err.originalError.cause : err
        assert.strictEqual(validation.message, 'Invalid string.', 'the error should be the string validation error, or have it as its cause')
        assert.strictEqual(err.code, 'EREQUEST')
        assert.strictEqual(err.name, 'RequestError')
        done()
      }).catch(done)
    },

    'bulk insert with length as max' (name, done) {
      const t = new sql.Table(name)
      t.create = true
      t.columns.add('a', sql.NVarChar, {
        length: 'max'
      })

      t.rows.add('JP1016')
      let req = new TestRequest()
      req.bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 1)

        req = new sql.Request()
        req.batch(`select * from ${name}`).then(result => {
          assert.strictEqual(result.recordset[0].a, 'JP1016')
          done()
        }).catch(done)
      }).catch(done)
    },

    'bulk load with columns declared without a length' (name, done) {
      // Table#declare creates each of these columns as max (an Xml column is bulk loaded
      // as an NVarChar(MAX))
      const t = new sql.Table(name)
      t.create = true
      t.columns.add('a', sql.NVarChar, { nullable: true })
      t.columns.add('b', sql.VarChar, { nullable: true })
      t.columns.add('c', sql.VarBinary, { nullable: true })
      t.columns.add('d', sql.Xml, { nullable: true })
      t.rows.add('JP1016', 'JP1016', Buffer.from('JP1016'), '<a>JP1016</a>')

      new TestRequest().bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 1, 'the bulk load should insert the row')
        return new sql.Request().batch(`select * from ${name}`)
      }).then(result => {
        assert.strictEqual(result.recordset[0].a, 'JP1016', 'the NVarChar column should hold the loaded value')
        assert.strictEqual(result.recordset[0].b, 'JP1016', 'the VarChar column should hold the loaded value')
        assert.deepStrictEqual(result.recordset[0].c, Buffer.from('JP1016'), 'the VarBinary column should hold the loaded value')
        assert.strictEqual(result.recordset[0].d, '<a>JP1016</a>', 'the Xml column should hold the loaded value')
        done()
      }).catch(done)
    },

    'bulk load of an Xml column into an existing xml column' (name, done) {
      const t = new sql.Table(name)
      t.create = false
      t.columns.add('a', sql.Xml, { nullable: true })
      t.rows.add('<a>JP1016</a>')

      new TestRequest().bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 1, 'the bulk load should insert the row')
        return new sql.Request().batch(`select * from ${name}`)
      }).then(result => {
        assert.strictEqual(result.recordset[0].a, '<a>JP1016</a>', 'the xml column should hold the loaded value')
        done()
      }).catch(done)
    },

    'bulk load of columns without a length into existing sized columns' (name, done) {
      // without table.create the target's column types are not known, so these keep the
      // length the driver gives them, which a sized column accepts
      const t = new sql.Table(name)
      t.create = false
      t.columns.add('a', sql.NVarChar, { nullable: true })
      t.columns.add('b', sql.VarChar, { nullable: true })
      t.columns.add('c', sql.VarBinary, { nullable: true })
      t.rows.add('JP1016', 'JP1016', Buffer.from('JP1016'))

      new TestRequest().bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 1, 'the bulk load should insert the row')
        return new sql.Request().batch(`select * from ${name}`)
      }).then(result => {
        assert.strictEqual(result.recordset[0].a, 'JP1016', 'the nvarchar(50) column should hold the loaded value')
        assert.strictEqual(result.recordset[0].b, 'JP1016', 'the varchar(50) column should hold the loaded value')
        assert.deepStrictEqual(result.recordset[0].c, Buffer.from('JP1016'), 'the varbinary(50) column should hold the loaded value')
        done()
      }).catch(done)
    },

    'bulk load of a column without a length into an existing sql_variant column' (name, done) {
      // a sql_variant column cannot hold a max value, so this relies on the column keeping
      // the driver's length too
      const t = new sql.Table(name)
      t.create = false
      t.columns.add('a', sql.NVarChar, { nullable: true })
      t.rows.add('JP1016')

      new TestRequest().bulk(t).then(result => {
        assert.strictEqual(result.rowsAffected, 1, 'the bulk load should insert the row')
        return new sql.Request().batch(`select cast(a as nvarchar(50)) as a, cast(sql_variant_property(a, 'BaseType') as nvarchar(128)) as type from ${name}`)
      }).then(result => {
        assert.strictEqual(result.recordset[0].a, 'JP1016', 'the sql_variant column should hold the loaded value')
        assert.strictEqual(result.recordset[0].type, 'nvarchar', 'the value should be stored as an nvarchar')
        done()
      }).catch(done)
    },

    'bulk load of spatial columns into existing geography and geometry columns' (name, done) {
      // the values are the bytes the server serializes these types to
      new sql.Request().query("select cast(geography::STGeomFromText('POINT(-122.36 47.656)', 4326) as varbinary(max)) as g, cast(geometry::STGeomFromText('POINT(1 2)', 0) as varbinary(max)) as m").then(result => {
        const t = new sql.Table(name)
        t.create = false
        t.columns.add('g', sql.Geography, { nullable: true })
        t.columns.add('m', sql.Geometry, { nullable: true })
        t.rows.add(result.recordset[0].g, result.recordset[0].m)
        return new TestRequest().bulk(t)
      }).then(result => {
        assert.strictEqual(result.rowsAffected, 1, 'the bulk load should insert the row')
        return new sql.Request().batch(`select g.STAsText() as g, m.STAsText() as m from ${name}`)
      }).then(result => {
        assert.strictEqual(result.recordset[0].g, 'POINT (-122.36 47.656)', 'the geography column should hold the loaded point')
        assert.strictEqual(result.recordset[0].m, 'POINT (1 2)', 'the geometry column should hold the loaded point')
        done()
      }).catch(done)
    },

    'bulk load of a UDT column into an existing hierarchyid column' (name, done) {
      new sql.Request().query("select cast(hierarchyid::Parse('/1/') as varbinary(max)) as h").then(result => {
        const t = new sql.Table(name)
        t.create = false
        t.columns.add('h', sql.UDT, { nullable: true })
        t.rows.add(result.recordset[0].h)
        return new TestRequest().bulk(t)
      }).then(result => {
        assert.strictEqual(result.rowsAffected, 1, 'the bulk load should insert the row')
        return new sql.Request().batch(`select h.ToString() as h from ${name}`)
      }).then(result => {
        assert.strictEqual(result.recordset[0].h, '/1/', 'the hierarchyid column should hold the loaded node')
        done()
      }).catch(done)
    },

    'parameters with length as max' (done) {
      const req = new TestRequest()
      req.input('nvarchar', sql.NVarChar('max'), 'JP1016')
      req.input('varchar', sql.VarChar('max'), 'JP1016')
      req.input('varbinary', sql.VarBinary('max'), Buffer.from('JP1016'))
      req.output('out', sql.NVarChar('max'), 'JP1016')
      req.query('select @nvarchar as nvarchar, @varchar as varchar, @varbinary as varbinary; set @out = @out + @out').then(result => {
        assert.strictEqual(result.recordset[0].nvarchar, 'JP1016', 'nvarchar(max) input should round-trip')
        assert.strictEqual(result.recordset[0].varchar, 'JP1016', 'varchar(max) input should round-trip')
        assert.deepStrictEqual(result.recordset[0].varbinary, Buffer.from('JP1016'), 'varbinary(max) input should round-trip')
        assert.strictEqual(result.output.out, 'JP1016JP1016', 'nvarchar(max) output should round-trip')
        done()
      }).catch(done)
    },

    'output parameters with a falsy initial value' (done) {
      const req = new TestRequest()
      req.output('i', sql.Int, 0)
      req.output('s', sql.NVarChar(10), '')
      req.output('b', sql.Bit, false)
      req.query("set @i = @i + 1; set @s = @s + N'x'; set @b = ~@b").then(result => {
        assert.strictEqual(result.output.i, 1, 'an int output starting at 0 should be incremented')
        assert.strictEqual(result.output.s, 'x', 'an nvarchar output starting empty should be appended to')
        assert.strictEqual(result.output.b, true, 'a bit output starting false should be flipped')

        const proc = new TestRequest()
        proc.input('in', sql.Int, 1)
        proc.output('out', sql.Int, 0)
        return proc.execute('__testInputOutputValue')
      }).then(result => {
        assert.strictEqual(result.output.out, 1, 'a procedure output starting at 0 should be added to')
        done()
      }).catch(done)
    },

    'prepared statement' (done) {
      const ps = new TestPreparedStatement()
      ps.input('num', sql.Int)
      ps.input('num2', sql.Decimal(5, 2))
      ps.input('chr', sql.VarChar(sql.MAX))
      ps.input('chr2', sql.VarChar(sql.MAX))
      ps.input('chr3', sql.VarChar(5))
      ps.input('chr4', sql.VarChar(sql.MAX))
      ps.prepare('select @num as number, @num2 as number2, @chr as chars, @chr2 as chars2, @chr3 as chars3, @chr3 as chars4').then(() => {
        ps.execute({ num: 555, num2: 666.77, chr: 'asdf', chr2: null, chr3: '', chr4: '' }).then(result => {
          assert.strictEqual(result.recordset.length, 1)
          assert.strictEqual(result.recordset[0].number, 555)
          assert.strictEqual(result.recordset[0].number2, 666.77)
          assert.strictEqual(result.recordset[0].chars, 'asdf')
          assert.strictEqual(result.recordset[0].chars2, null)
          assert.strictEqual(result.recordset[0].chars3, '')
          assert.strictEqual(result.recordset[0].chars4, '')

          ps.unprepare(done)
        }).catch(err => {
          ps.unprepare(() => done(err))
        })
      }).catch(done)
    },

    'prepared statement that fails to prepare throws' (done) {
      const req = new TestPreparedStatement()
      req.prepare('some nonsense')
        .then(() => {
          return req.unprepare()
        })
        .then(() => {
          done(new Error('Unexpectedly prepared bad statement'))
        })
        .catch((err) => {
          // assert the error is as expected
          assert.ok(err)
          assert.strictEqual(err.code, 'EREQUEST')
          done()
        }).catch(done)
    },

    'prepared statement with duplicate parameters throws' (done) {
      const req = new TestPreparedStatement()
      try {
        req.input('in', sql.Int, null)
        req.output('in', sql.Int)
      } catch (err) {
        assert.ok(err)
        assert.strictEqual(err.code, 'EDUPEPARAM')
        done()
        return
      }
      assert.fail('failed to throw on duplicate paramter')
      done()
    },

    'prepared statement parameters can be replaced' (done) {
      const req = new TestPreparedStatement()
      req.input('in', sql.Int, null)
      req.replaceInput('in', sql.VarChar, 'test')
      req.output('out', sql.VarChar)
      req.replaceOutput('out', sql.Int)
      assert.strictEqual(req.parameters.in.type, sql.VarChar().type)
      assert.strictEqual(req.parameters.out.type, sql.Int().type)
      done()
    },

    'prepared statement with affected rows' (done) {
      const ps = new TestPreparedStatement()
      ps.input('data', sql.VarChar(50))
      ps.prepare('insert into prepstm_test values (@data);insert into prepstm_test values (@data);delete from prepstm_test;').then(result => {
        ps.execute({ data: 'abc' }).then(result => {
          assert.deepStrictEqual(result.rowsAffected, [1, 1, 2])

          ps.unprepare(done)
        }).catch(done)
      }).catch(done)
    },

    'prepared statement in transaction' (done) {
      const tran = new TestTransaction()
      tran.begin().then(() => {
        const ps = new TestPreparedStatement(tran)
        ps.input('num', sql.Int)
        ps.prepare('select @num as number').then(() => {
          assert.ok(tran._acquiredConnection === ps._acquiredConnection)

          ps.execute({ num: 555 }).then(result => {
            assert.strictEqual(result.recordsets[0].length, 1)
            assert.strictEqual(result.recordsets[0][0].number, 555)

            ps.unprepare().then(() => {
              tran.commit(done)
            }).catch(done)
          }).catch(done)
        }).catch(done)
      }).catch(done)
    },

    'prepared statement in a transaction the server rolls back' (config, done) {
      preparedStatementInTransactionTheServerRollsBack(config, false, done)
    },

    'prepared statement in a transaction the server rolls back, which then begins again' (config, done) {
      preparedStatementInTransactionTheServerRollsBack(config, true, done)
    },

    'prepared statement with duplicate output column names' (done) {
      const ps = new TestPreparedStatement()
      ps.arrayRowMode = true
      ps.input('num', sql.Int)
      ps.input('num2', sql.Decimal(5, 2))
      ps.prepare('select @num as number, @num2 as number').then(() => {
        ps.execute({ num: 555, num2: 666.77 }).then(result => {
          assert.strictEqual(result.recordset.length, 1)
          assert.ok(result.recordset[0] instanceof Array)
          assert.strictEqual(result.recordset[0][0], 555)
          assert.strictEqual(result.recordset[0][1], 666.77)

          ps.unprepare(done)
        }).catch(err => {
          ps.unprepare(() => done(err))
        })
      }).catch(done)
    },

    'prepared statement with streaming and no callback' (done) {
      const ps = new TestPreparedStatement()
      ps.stream = true
      ps.input('num', sql.Int)
      ps.prepare('select @num as number').then(() => {
        const req = ps.execute({ num: 123 })
        const rows = []

        req.on('row', row => rows.push(row))
        req.on('error', err => {
          ps.unprepare(() => done(err))
        })
        req.on('done', () => {
          assert.strictEqual(rows.length, 1)
          assert.strictEqual(rows[0].number, 123)
          ps.unprepare(done)
        })
      }).catch(done)
    },

    'prepared statement uses its own stream and arrayRowMode settings' (done) {
      // the README says that a prepared statement does not take these from the pool config
      const config = readConfig()
      config.stream = true
      config.arrayRowMode = true
      const pool = new sql.ConnectionPool(config)
      const ps = new sql.PreparedStatement(pool)
      pool.connect().then(() => ps.prepare('select 1 as a')).then(() => {
        return ps.execute({})
      }).then(result => {
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'the rows should be returned as objects, all at once')
        ps.arrayRowMode = true
        return ps.execute({})
      }).then(result => {
        assert.deepStrictEqual(result.recordset, [[1]], 'with ps.arrayRowMode set, the rows should be arrays')
      }).finally(() => {
        return ps.unprepare().catch(() => {}).then(() => pool.close())
      }).then(() => done(), done)
    },

    'unprepare gives the connection back when it fails' (config, failure, onTransaction, done) {
      const pool = new sql.ConnectionPool(config)
      const admin = new sql.ConnectionPool(config)
      const transaction = onTransaction ? new sql.Transaction(pool) : null
      const statement = new sql.PreparedStatement(transaction || pool)
      let connection

      Promise.all([pool.connect(), admin.connect()]).then(() => {
        return transaction && transaction.begin()
      }).then(() => {
        return statement.prepare('select @@spid as spid')
      }).then(() => statement.execute({})).then(result => {
        connection = statement._acquiredConnection
        if (failure === 'session killed') {
          // the connection is dead
          return admin.request().query(`kill ${result.recordset[0].spid}`)
        }
        // the connection is alive, and the statement stays prepared on it
        statement._handle += 1000
      }).then(() => {
        return statement.unprepare().then(() => {
          throw new Error('unprepare should reject')
        }, err => {
          if (failure === 'unknown handle') {
            assert.strictEqual(err.number, 8179, `unprepare should reject with the error the server reported, got ${err}`)
          }
        })
      }).then(() => {
        assert.strictEqual(statement.prepared, false, 'the statement should no longer be prepared')
        assert.strictEqual(statement._acquiredConnection, null, 'the statement should give its connection back')
        return pool._poolValidate(connection)
      }).then(valid => {
        assert.strictEqual(valid, false, 'the pool should not lend the connection out again')
        if (!transaction) return
        return transaction.rollback().catch(err => {
          // a dead connection cannot roll back, and with abortTransactionOnError the server ends the
          // transaction at the error, but the statement should not hold up the transaction
          if (failure === 'unknown handle' ? err.code !== 'EABORT' : err.code === 'EREQINPROG') throw err
        })
      }).then(() => {
        return pool.close()
      }).then(() => admin.close()).then(() => done(), err => {
        // on a regression the statement still holds its connection, and closing the pool waits for it
        if (statement._acquiredConnection) statement.parent.release(statement._acquiredConnection)
        if (transaction && transaction._acquiredConnection) pool.release(transaction._acquiredConnection)
        Promise.all([pool.close(), admin.close()]).then(() => done(err), () => done(err))
      })
    },

    'transaction with rollback' (done) {
      let tbegin = false
      let tcommit = false
      let trollback = false

      const tran = new TestTransaction()
      tran.begin().then(() => {
        let req = tran.request()
        req.query('insert into tran_test values (\'test data\')').then(result => {
          let locked = true

          req = new TestRequest()
          req.query('select * from tran_test with (nolock)').then(result => {
            assert.strictEqual(result.recordset.length, 1)
            assert.strictEqual(result.recordset[0].data, 'test data')

            setTimeout(() => {
              if (!locked) return done(new Error('Unlocked before rollback.'))

              tran.rollback().catch(done)
            }, 100)
          }).catch(done)

          req = new TestRequest()
          req.query('select * from tran_test').then(result => {
            assert.strictEqual(result.recordset.length, 0)

            locked = false

            setTimeout(() => {
              assert.strictEqual(tbegin, true)
              assert.strictEqual(tcommit, false)
              assert.strictEqual(trollback, true)

              done()
            }, 100)
          }).catch(done)
        }).catch(done)
      }).catch(done)

      tran.on('begin', () => { tbegin = true })
      tran.on('commit', () => { tcommit = true })
      tran.on('rollback', (aborted) => {
        assert.strictEqual(aborted, false)
        trollback = true
      })
    },

    'transaction with commit' (done) {
      let tbegin = false
      let tcommit = false
      let trollback = false

      const tran = new TestTransaction()
      tran.begin().then(() => {
        let req = tran.request()
        req.query('insert into tran_test values (\'test data\')').then(result => {
          // In this case, table tran_test is locked until we call commit
          let locked = true

          req = new sql.Request()
          req.query('select * from tran_test').then(result => {
            assert.strictEqual(result.recordset.length, 1)
            assert.strictEqual(result.recordset[0].data, 'test data')

            locked = false
          }).catch(done)

          setTimeout(() => {
            if (!locked) return done(new Error('Unlocked before commit.'))

            tran.commit().then(result => {
              assert.strictEqual(tbegin, true)
              assert.strictEqual(tcommit, true)
              assert.strictEqual(trollback, false)

              setTimeout(() => {
                if (locked) { return done(new Error('Still locked after commit.')) }

                done()
              }, 200)
            }).catch(done)
          }, 200)
        }).catch(done)
      }).catch(done)

      tran.on('begin', () => { tbegin = true })
      tran.on('commit', () => { tcommit = true })
      tran.on('rollback', () => { trollback = true })
    },

    'commit or rollback rejects when the server has already ended the transaction' (method, done) {
      const tran = new TestTransaction()
      tran.begin().then(() => {
        // with XACT_ABORT on, the failing statement has the server roll the transaction
        // back; the option is set inside sp_executesql, so it reverts when that batch ends
        // and leaves the pooled connection as it was
        return tran.request().query('exec sp_executesql N\'set xact_abort on; select 1 / 0\'').then(() => {
          return tran.rollback().then(() => { throw new Error('the statement should fail') })
        }, () => tran[method]().then(() => {
          throw new Error(`${method} should reject once the server has rolled the transaction back`)
        }, err => {
          assert.ok(err instanceof sql.TransactionError, `${method} should reject with a TransactionError, got ${err}`)
        }))
      }).then(() => done()).catch(done)
    },

    'abort reason when a prepared statement has the server roll the transaction back' (config, done) {
      const pool = new sql.ConnectionPool(Object.assign({}, config, {
        options: Object.assign({}, config.options, { abortTransactionOnError: true })
      }))
      pool.connect().then(async () => {
        const tran = new sql.Transaction(pool)
        await tran.begin()
        const ps = new sql.PreparedStatement(tran)
        ps.input('divisor', sql.Int)
        await ps.prepare('select 1 / @divisor as quotient')

        // the error has the server roll the transaction back
        let reason
        await assert.rejects(ps.execute({ divisor: 0 }), err => {
          assert.strictEqual(err.code, 'EREQUEST')
          reason = err
          return true
        })

        for (const method of ['commit', 'rollback']) {
          await assert.rejects(tran[method](), err => {
            assert.ok(err instanceof sql.TransactionError, `${method}() should reject with a TransactionError, got ${err}`)
            assert.strictEqual(err.code, 'EABORT')
            assert.strictEqual(err.originalError, reason, `${method}() should give the error of the statement as originalError, got ${err.originalError}`)
            return true
          })
        }

        await ps.unprepare()
      }).then(() => pool.close()).then(() => done(), err => {
        // reported first, as closing the pool waits for a connection that is still lent out
        done(err)
        pool.close().catch(() => {})
      })
    },

    'rollback while a request is in progress reports a rollback error' (done) {
      const tran = new TestTransaction()
      tran.begin().then(() => {
        const inflight = tran.request().query('waitfor delay \'00:00:01\'')
        setTimeout(() => {
          tran.rollback().then(() => {
            throw new Error('rollback should reject while a request is in progress')
          }, err => inflight.then(() => tran.rollback()).then(() => {
            assert.strictEqual(err.code, 'EREQINPROG', 'rollback should be refused while a request is in progress')
            assert.match(err.message, /rollback/, 'the error should be about the rollback')
          })).then(() => done()).catch(done)
        }, 100)
      }).catch(done)
    },

    'transaction throws on bad isolation level' (done) {
      const tran = new TestTransaction()
      tran.begin('bad isolation level').then(() => {
        throw new Error('begin() should reject a bad isolation level')
      }, err => {
        assert.ok(err instanceof sql.TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
        assert.strictEqual(err.message, 'Invalid isolation level.')
        assert.strictEqual(err.code, 'EARGS', 'the rejection should have a code')
      }).then(() => done(), done)
    },

    'transaction rejects isolation levels that sql.ISOLATION_LEVEL does not have' (config, done) {
      const pool = new sql.ConnectionPool(Object.assign({}, config, { pool: { min: 0, max: 1, acquireTimeoutMillis: 2000 } }))
      const invalid = err => {
        assert.ok(err instanceof sql.TransactionError, `the rejection should be a TransactionError, got ${err.name}: ${err.message}`)
        assert.strictEqual(err.message, 'Invalid isolation level.', 'the rejection should be about the isolation level')
        assert.strictEqual(err.code, 'EARGS', 'the rejection should have a code')
        return true
      }
      const levelQuery = 'select transaction_isolation_level as level from sys.dm_exec_sessions where session_id = @@spid'
      pool.connect().then(async () => {
        // this transaction holds the only connection, so a begin that tried to borrow one would
        // wait for it and fail with a timeout
        const holder = new sql.Transaction(pool)
        await holder.begin()

        // 0 is not a level, though tedious reads it as "keep the level of the session"
        for (const level of [0, NaN, '']) {
          await assert.rejects(new sql.Transaction(pool).begin(level), invalid, `begin(${String(level)}) should be rejected`)
        }
        for (const level of [0, undefined, null, 99, '2', 2.5]) {
          const tran = new sql.Transaction(pool)
          tran.isolationLevel = level
          await assert.rejects(tran.begin(), invalid, `an isolationLevel property of ${String(level)} should be rejected`)
        }

        await holder.commit()

        // begin(null) gives no level, so the property is used
        const tran = new sql.Transaction(pool)
        tran.isolationLevel = sql.ISOLATION_LEVEL.SERIALIZABLE
        await tran.begin(null)
        const result = await tran.request().query(levelQuery)
        await tran.commit()
        assert.strictEqual(result.recordset[0].level, sql.ISOLATION_LEVEL.SERIALIZABLE, 'begin(null) should begin at the level of the isolationLevel property')
      }).then(() => pool.close()).then(() => done(), err => {
        pool.close().catch(() => {})
        done(err)
      })
    },

    'transaction accepts good isolation levels' (done) {
      const promises = Object.keys(ISOLATION_LEVELS).map(level => {
        const tran = new TestTransaction()
        return tran.begin(ISOLATION_LEVELS[level]).then(() => {
          return tran.request().query('SELECT 1 AS num')
            .catch(err => {
              return tran.abort().then(() => Promise.reject(err))
            })
            .then(() => tran.commit())
        })
      })
      Promise.all(promises).then(() => done()).catch(err => {
        done(err)
      })
    },

    'transaction uses default isolation level' (done) {
      assert.strictEqual(sql.Transaction.defaultIsolationLevel, ISOLATION_LEVELS.READ_COMMITTED)
      // sql.Transaction is the driver's subclass of the base class
      sql.Transaction.defaultIsolationLevel = ISOLATION_LEVELS.SERIALIZABLE
      let tran
      try {
        tran = new TestTransaction()
      } finally {
        delete sql.Transaction.defaultIsolationLevel
      }
      assert.strictEqual(tran.isolationLevel, ISOLATION_LEVELS.SERIALIZABLE, 'a new transaction should take the default set on sql.Transaction')

      tran.begin().then(() => {
        return tran.request().query('select transaction_isolation_level as level from sys.dm_exec_sessions where session_id = @@spid')
      }).then(result => {
        // sys.dm_exec_sessions numbers the levels as sql.ISOLATION_LEVEL does
        assert.strictEqual(result.recordset[0].level, ISOLATION_LEVELS.SERIALIZABLE, 'the transaction should run at the default isolation level')
        return tran.commit()
      }).then(() => done(), err => {
        // give the connection back, so that the pool can still close
        tran.rollback().catch(() => {}).then(() => done(err))
      })
    },

    'transaction with error' (done) {
      let expectedMessage = null
      versionHelper.isSQLServer2019OrNewer(sql).then(isSQLServer2019OrNewer => {
        const tran = new TestTransaction()
        tran.begin().then(() => {
          let rollbackHandled = false

          const req = tran.request()
          req.query('insert into tran_test values (\'asdfasdfasdfasdfasdfasdfasdfasdfasdfasdfasdfasdfasd\')').catch(err => {
            assert.ok(err)

            if (isSQLServer2019OrNewer) {
              const config = readConfig()
              const configDatabase = config.database
              const databaseName = configDatabase || 'master'
              expectedMessage = "String or binary data would be truncated in table '" + databaseName + ".dbo.tran_test', column 'data'. Truncated value: 'asdfasdfasdfasdfasdfasdfasdfasdfasdfasdfasdfasdfas'."
            } else {
              expectedMessage = 'String or binary data would be truncated.'
            }
            assert.strictEqual(err.message, expectedMessage)

            tran.rollback().catch(err => {
              assert.ok(err)
              assert.strictEqual(err.message, 'Transaction has been aborted.')

              if (!rollbackHandled) { return done(new Error("Rollback event didn't fire.")) }

              done()
            }).catch(done)
          }).catch(done)

          tran.on('rollback', function (aborted) {
            try {
              assert.strictEqual(aborted, true)
            } catch (err) {
              done(err)
            }

            rollbackHandled = true
          })
        })
      }).catch(done)
    },

    'transaction with synchronous error' (done) {
      const tran = new TestTransaction()
      tran.begin().then(() => {
        const req = tran.request()
        req.input('date', sql.TinyInt, 1561651515615)

        // the transaction is rolled back either way, so a failure is reported rather than
        // left holding a connection
        req.execute('someStoreProc').then(() => {
          tran.rollback(() => done(new Error('executing a procedure that does not exist should fail')))
        }, () => {
          tran.rollback(done)
        })
      }).catch(done)
    },

    'gives the connection back when a transaction fails to begin' (config, done) {
      // with one connection in the pool, nothing more can run unless the transaction gives
      // back any connection it borrowed
      const pool = new sql.ConnectionPool(Object.assign({}, config, { pool: { min: 0, max: 1, acquireTimeoutMillis: 5000 } }))
      pool.connect().then(() => {
        const tran = new sql.Transaction(pool)
        tran.isolationLevel = 99
        return tran.begin().then(() => {
          throw new Error('begin() should reject an isolation level that does not exist')
        }, err => {
          assert.ok(err instanceof sql.TransactionError, `the rejection should be a TransactionError, got ${err.name}: ${err.message}`)
        })
      }).then(() => {
        return pool.request().query('select 1 as v')
      }).then(result => {
        assert.strictEqual(result.recordset[0].v, 1, 'the pool should lend the connection out again')
        return pool.close()
      }).then(() => done(), err => {
        // a pool that is missing a connection never finishes closing
        pool.close().catch(() => {})
        done(err)
      })
    },

    async 'discards the connection after a failed transaction request' (method, config) {
      const pool = await new sql.ConnectionPool({
        ...config,
        pool: { min: 1, max: 1 }
      }).connect()
      try {
        const tx = pool.transaction()
        await tx.begin()
        const query = tx.request().query('select 1')
        await Promise.all([query, assert.rejects(tx[method](), { code: 'EREQINPROG' }, `${method}() should be refused while a request runs`)])

        const connection = tx._acquiredConnection
        // Fail before SQL Server receives the request, leaving the transaction open.
        const failure = new Error('transaction request failed')
        if (driver === 'tedious') {
          connection[method + 'Transaction'] = callback => setImmediate(callback, failure)
        } else {
          const queryRaw = connection.queryRaw
          connection.queryRaw = () => {
            connection.queryRaw = queryRaw
            throw failure
          }
        }

        const pending = tx[method]()
        await Promise.all([
          assert.rejects(pending, /transaction request failed/, `${method}() should fail with the error of its request`),
          assert.rejects(tx.rollback(), { code: 'EREQINPROG' }, `rollback() should be refused while ${method}() runs`)
        ])
        const result = await pool.request().query('select @@trancount as depth')
        assert.strictEqual(result.recordset[0].depth, 0, 'the next request should not run in the transaction that failed to end')
      } finally {
        await pool.close()
      }
    },

    'closes the connection when the request to begin a transaction times out' (config, done) {
      // what the server sends is held back once `delay` is set, so the server has begun the
      // transaction by the time the client gives up waiting to hear that it has
      let delay = 0
      // where the pool would have connected: tedious takes options.port over port, and the pool
      // defaults port to 1433
      const port = (config.options && config.options.port) || config.port || 1433
      const sockets = new Set()
      const proxy = net.createServer(client => {
        const server = net.connect(port, config.server)
        for (const socket of [client, server]) {
          sockets.add(socket)
          socket.on('error', () => {})
          socket.on('close', () => {
            client.destroy()
            server.destroy()
          })
        }
        client.pipe(server)
        // each chunk goes on `delay` after it arrives, in the order it arrived
        let sent = Promise.resolve()
        server.on('data', chunk => {
          const due = Date.now() + delay
          sent = sent.then(() => new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now())))).then(() => client.write(chunk))
        })
      })

      let pool
      const stopProxy = () => {
        for (const socket of sockets) socket.destroy()
        return new Promise(resolve => proxy.close(resolve))
      }

      proxy.listen(0, 'localhost', () => {
        pool = new sql.ConnectionPool(Object.assign({}, config, {
          server: 'localhost',
          port: proxy.address().port,
          options: Object.assign({}, config.options, { port: undefined }),
          requestTimeout: 300,
          validateConnection: 'socket',
          pool: { min: 0, max: 1, acquireTimeoutMillis: 5000 }
        }))
        pool.connect().then(() => {
          // the pool's one connection is logged in before anything is held back, with time to
          // spare, as the begin below is the only request meant to run out of it
          return pool.request({ requestTimeout: 15000 }).query('select 1 as v')
        }).then(() => {
          delay = 1500
          return new sql.Transaction(pool).begin().then(() => {
            throw new Error('begin() should time out')
          }, err => {
            assert.ok(err instanceof sql.TransactionError, `the rejection should be a TransactionError, got ${err.name}: ${err.message}`)
            assert.strictEqual(err.code, 'ETIMEOUT', 'begin() should time out')
            delay = 0
            // a connection takes its request timeout from the pool's config as it is made, so
            // the one that replaces this connection has the usual timeout: a slow server can
            // take more than 300ms over a begin or commit that nothing is holding back, and
            // the timeout of a transaction's begin and commit cannot be set per request
            pool.config.requestTimeout = 15000
          })
        }).then(() => {
          // the next transaction gets the pool's one connection, so it has to be one with
          // nothing left open on it for what it commits to last
          const tran = new sql.Transaction(pool)
          return tran.begin()
            .then(() => tran.request().query('insert into tran_begin_test values (\'committed\')'))
            .then(() => tran.commit())
        }).then(() => {
          return pool.request().query('select @@trancount as n')
        }).then(result => {
          assert.strictEqual(result.recordset[0].n, 0, 'the commit should end the only transaction on the connection')
          return pool.close()
        }).then(() => {
          // read on a connection of its own, which nothing else has set up
          const reader = new sql.ConnectionPool(config)
          return reader.connect()
            .then(() => reader.request().query('select data from tran_begin_test'))
            .finally(() => reader.close())
        }).then(result => {
          assert.deepStrictEqual(result.recordset, [{ data: 'committed' }], 'the committed row should outlast the connection that committed it')
        }).then(() => stopProxy().then(() => done()), err => {
          // a pool that is missing a connection never finishes closing
          if (pool) pool.close().catch(() => {})
          stopProxy().then(() => done(err))
        })
      })
    },

    'transaction name is stored as given' (config, done) {
      // Before TDS 7.2 tedious builds the name into `BEGIN TRAN <name>` as SQL text; from 7.2 it
      // sends it as data. Either way the server should store the name it was given, and nothing
      // in it should run.
      const pool = new sql.ConnectionPool(config)
      const names = ['x;create table tn_canary(a int)', 'commit', 'tx', 'my tx', 'a]b', '[x]']
      const tdsVersion = config.options && config.options.tdsVersion

      ;(async () => {
        await pool.connect()
        await pool.request().batch("if object_id('dbo.tn_canary') is not null drop table dbo.tn_canary")
        for (const name of names) {
          const tran = new sql.Transaction(pool)
          tran.name = name
          await tran.begin()
          if (tdsVersion) {
            // the version tedious records is the one the server agreed, which decides how the name is sent
            assert.strictEqual(tran._acquiredConnection.config.options.tdsVersion, tdsVersion, `the connection should use TDS ${tdsVersion}`)
          }
          let result
          try {
            result = await tran.request().query(`select @@trancount as trancount, object_id('dbo.tn_canary') as canary,
              (select t.name from sys.dm_tran_session_transactions s join sys.dm_tran_active_transactions t
                on t.transaction_id = s.transaction_id where s.session_id = @@spid) as name`)
          } finally {
            await tran.rollback()
          }
          const row = result.recordset[0]
          assert.strictEqual(row.canary, null, `nothing in ${JSON.stringify(name)} should have run`)
          assert.strictEqual(row.trancount, 1, `${JSON.stringify(name)} should leave a transaction open`)
          assert.strictEqual(row.name, name, `${JSON.stringify(name)} should be stored as given`)
        }
      })().then(() => pool.close().then(() => done(), done), err => {
        pool.close().catch(() => {})
        done(err)
      })
    },

    'cancel request' (done, message) {
      const req = new TestRequest()
      req.query('waitfor delay \'00:00:05\';select 1').catch(err => {
        assert.ok((message ? (message.exec(err.message) != null) : (err instanceof sql.RequestError)))

        done()
      })

      req.cancel()
    },

    'cancel a running request' (cancels, done) {
      const req = new TestRequest()
      req.query('waitfor delay \'00:00:05\'; select 1 as a').then(result => {
        assert.ok(!cancels, 'the request should be cancelled')
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'a request that cannot be cancelled should run to the end')
      }, err => {
        assert.ok(cancels, `the request should not fail: ${err.message}`)
        assert.strictEqual(err.code, 'ECANCEL', 'the request should fail as cancelled')
        assert.strictEqual(err.number, undefined, 'an error that did not come from SQL Server should have no error number')
      }).then(() => done(), done)

      // by then the query is running
      setTimeout(() => req.cancel(), 1000)
    },

    'repeat calls to connect resolve' (config, done) {
      const pool = new sql.ConnectionPool(config)
      Promise.all([pool.connect(), pool.connect()])
        .then(([pool1, pool2]) => {
          assert.strictEqual(pool, pool1)
          assert.strictEqual(pool, pool2)
          done()
        })
        .catch(done)
    },

    'calls to close during connection throw' (config, done) {
      const pool = new sql.ConnectionPool(config)
      Promise.all([
        pool.connect(),
        pool.close().catch((err) => {
          assert.strictEqual(err.code, 'ECONNECTING')
          assert.strictEqual(err.message, 'Cannot close a pool while it is connecting')
        })
      ]).then(() => {
        assert.ok(pool.connected)
        done()
      }).catch(done)
    },

    'calls to close during connection call back exactly once' (config, done) {
      const pool = new sql.ConnectionPool(config)
      const calls = []
      const connecting = pool.connect()
      // the callback form is used deliberately: a promise settles only once, so it
      // cannot observe a callback being invoked a second time
      pool.close((err) => calls.push(err))
      connecting.then(() => {
        assert.strictEqual(calls.length, 1, 'close() during connect should invoke its callback exactly once')
        assert.ok(calls[0] instanceof Error, 'close() during connect should call back with an error')
        assert.strictEqual(calls[0].code, 'ECONNECTING')
        assert.strictEqual(calls[0].message, 'Cannot close a pool while it is connecting')
        pool.close(done)
      }).catch(done)
    },

    'calls to connect during close throw' (config, done) {
      const pool = new sql.ConnectionPool(config)
      let lender
      let conn
      let closing
      pool.connect().then(() => {
        lender = pool.pool
        return pool.acquire()
      }).then(acquired => {
        conn = acquired
        // the close waits for the borrowed connection, and connect() is refused until it has finished
        closing = pool.close()
        return within(pool.connect().then(() => {
          throw new Error('connect() should be refused while the pool is closing')
        }, err => {
          assert.ok(err instanceof sql.ConnectionError, 'connect() during close should reject with a ConnectionError')
          assert.strictEqual(err.code, 'ECLOSING')
          assert.strictEqual(err.message, 'Cannot connect a pool while it is closing')
        }), 'connect() during close should settle')
      }).then(() => {
        pool.release(conn)
        return within(closing, 'close() should finish once the connection is released')
      }).then(() => pool.connect()).then(() => pool.request().query('select 1 as a')).then(result => {
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'the pool should work again once its close has finished')
        return pool.close()
      }).then(() => done(), err => {
        // On a regression, connect() replaces the tarn pool that lent the connection. The close
        // finishes only when that tarn pool has the connection back, so it is given back there.
        // tarn does nothing with a connection that it has not lent
        if (conn) lender.release(conn)
        within(Promise.resolve(closing).catch(() => {}).then(() => pool.close()), 'the pool should close')
          .then(() => done(err), () => done(err))
      })
    },

    'connect during close while a prepared statement holds a connection' (config, done) {
      // close() waits for the statement to give its connection back. connect() is refused until
      // then: a new tarn pool would take the connection in place of the one that closes
      const pool = new sql.ConnectionPool(config)
      const statement = new sql.PreparedStatement(pool)
      let lender
      let conn
      let closing
      let closed = false

      pool.connect().then(() => statement.prepare('select 1 as value')).then(() => {
        lender = pool.pool
        conn = statement._acquiredConnection
        closing = pool.close().then(() => { closed = true })
        return within(pool.connect().then(() => {
          throw new Error('connect() should be refused while the pool is closing')
        }, err => {
          assert.ok(err instanceof sql.ConnectionError, 'connect() during close should reject with a ConnectionError')
          assert.strictEqual(err.code, 'ECLOSING')
        }), 'connect() during close should settle')
      }).then(() => {
        assert.strictEqual(closed, false, 'close should wait for the prepared statement')
        return within(statement.unprepare(), 'unprepare() during close should settle')
      }).then(() => {
        assert.strictEqual(statement.prepared, false)
        return within(closing, 'unprepare() should let close finish')
      }).then(() => {
        assert.strictEqual(pool.connected, false, 'the pool should not be connected once its close has finished')
      }).then(() => done(), err => {
        // On a regression, the close cannot finish until the tarn pool that lent the connection has
        // it back. tarn does nothing with a connection that it has not lent
        if (conn) lender.release(conn)
        within(Promise.resolve(closing).catch(() => {}).then(() => pool.close()), 'the pool should close')
          .then(() => done(err), () => done(err))
      })
    },

    'calls to begin or prepare while the pool is not connected reject with ECONNCLOSED' (config, done) {
      const pool = new sql.ConnectionPool(config)
      const poolErrors = []
      pool.on('error', err => poolErrors.push(err))
      const attempt = () => Promise.allSettled([
        new sql.Transaction(pool).begin(),
        new sql.PreparedStatement(pool).prepare('select 1')
      ]).then(results => results.map(result => result.reason?.code))

      const connecting = pool.connect()
      attempt().then(duringConnect => connecting
        .then(() => pool.close())
        .then(attempt)
        .then(afterClose => {
          assert.deepStrictEqual(duringConnect, ['ECONNCLOSED', 'ECONNCLOSED'], 'begin() and prepare() during connect should reject with ECONNCLOSED')
          assert.deepStrictEqual(afterClose, ['ECONNCLOSED', 'ECONNCLOSED'], 'begin() and prepare() after close should reject with ECONNCLOSED')
          assert.deepStrictEqual(poolErrors, [], 'there should be no pool error event from a call made while the pool is not connected')
        })
      ).then(() => done(), done)
    },

    'unprepare while pool is closing' (config, transactionEnd, useCallback, done) {
      const pool = new sql.ConnectionPool(config)
      const transaction = transactionEnd ? new sql.Transaction(pool) : null
      const statement = new sql.PreparedStatement(transaction || pool)
      let closing
      let closed = false
      let unprepareCallbacks = 0

      pool.connect().then(() => transaction && transaction.begin()).then(() => {
        return statement.prepare('select 1 as value')
      }).then(() => {
        closing = pool.close().then(() => { closed = true })
        assert.strictEqual(pool.connected, false)
        return Promise.all([
          assert.rejects(statement.execute({}), { code: 'ECONNCLOSED' }),
          assert.rejects(pool.request().query('select 2'), { code: 'ECONNCLOSED' }),
          assert.rejects(new sql.Transaction(pool).begin(), { code: 'ECONNCLOSED' }),
          assert.rejects(new sql.PreparedStatement(pool).prepare('select 2'), { code: 'ECONNCLOSED' })
        ])
      }).then(() => {
        assert.strictEqual(closed, false, 'close should wait for the prepared statement')
        if (transaction) {
          return assert.rejects(transaction[transactionEnd](), { code: 'EREQINPROG' })
        }
      }).then(() => {
        if (!useCallback) return statement.unprepare()
        return new Promise((resolve, reject) => {
          statement.unprepare(err => {
            unprepareCallbacks++
            return err ? reject(err) : resolve()
          })
        })
      }).then(() => {
        assert.strictEqual(statement.prepared, false)
        assert.strictEqual(statement._acquiredConnection, null)
        if (transaction) return transaction[transactionEnd]()
      }).then(() => closing).then(() => {
        assert.strictEqual(closed, true, 'unprepare should let close finish')
        assert.strictEqual(unprepareCallbacks, useCallback ? 1 : 0)
        return assert.rejects(statement.unprepare(), { code: 'ENOTPREPARED' })
      }).then(() => done(), err => {
        // On a regression, close cannot finish until the held connection is returned.
        if (statement._acquiredConnection) statement.parent.release(statement._acquiredConnection)
        if (transaction && transaction._acquiredConnection) pool.release(transaction._acquiredConnection)
        pool.close().then(() => done(err), () => done(err))
      })
    },

    'finish transaction while pool is closing' (config, transactionEnd, done) {
      const pool = new sql.ConnectionPool(config)
      const transaction = new sql.Transaction(pool)
      let closing
      let closed = false

      pool.connect().then(() => {
        return pool.request().query('delete from tran_test where data = \'shutdown\'')
      }).then(() => transaction.begin()).then(() => {
        return transaction.request().query('insert into tran_test values (\'shutdown\')')
      }).then(() => {
        closing = pool.close().then(() => { closed = true })
        return assert.rejects(transaction.request().query('select 2'), { code: 'ECONNCLOSED' })
      }).then(() => {
        assert.strictEqual(closed, false, 'close should wait for the transaction')
        return transaction[transactionEnd]()
      }).then(() => closing).then(() => {
        assert.strictEqual(closed, true, 'ending the transaction should let close finish')
        assert.strictEqual(transaction._acquiredConnection, null)
        return new sql.Request().query('select data from tran_test where data = \'shutdown\'')
      }).then(result => {
        assert.deepStrictEqual(result.recordset, transactionEnd === 'commit' ? [{ data: 'shutdown' }] : [], 'the transaction outcome should outlast its connection')
      }).catch(err => {
        if (transaction._acquiredConnection) pool.release(transaction._acquiredConnection)
        return pool.close().then(() => { throw err })
      }).finally(() => new sql.Request().query('delete from tran_test where data = \'shutdown\'')).then(() => done(), done)
    },

    'connection healthy works' (config, done) {
      const pool = new sql.ConnectionPool(config)
      assert.ok(!pool.healthy)
      pool.connect().then(() => {
        assert.ok(pool.healthy)
        return pool.close()
      }).then(() => {
        assert.ok(!pool.healthy)
        done()
      }).catch(done)
    },

    'healthy connection goes bad' (config, done) {
      const pool = new sql.ConnectionPool(Object.assign({}, config, {
        pool: {
          min: 0,
          max: 1
        }
      }))
      const ogCreate = pool._poolCreate.bind(pool)
      assert.ok(!pool.healthy)
      pool.connect().then(() => {
        assert.ok(pool.healthy)
        pool._poolCreate = () => {
          return Promise.reject(new sql.ConnectionError('Synthetic error'))
        }
        return pool.acquire().then((conn) => {
          try {
            assert.fail('acquire resolved unexpectedly')
          } finally {
            pool.release(conn)
          }
        }).catch(() => {
          assert.ok(pool.pool.numUsed() + pool.pool.numFree() <= 0)
          assert.ok(!pool.healthy)
        })
      }).then(() => {
        pool._poolCreate = ogCreate
        return pool.acquire().then((conn) => {
          try {
            assert.ok(pool.healthy)
          } finally {
            pool.release(conn)
          }
        })
      }).then(() => {
        return pool.close()
      }).then(() => {
        assert.ok(!pool.healthy)
        done()
      }).catch(done)
    },

    'request timeout' (done, driver, message) {
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 1000 // note: msnodesqlv8 doesn't support timeouts less than 1 second

      new sql.ConnectionPool(config).connect().then(conn => {
        const req = new TestRequest(conn)
        req.query('waitfor delay \'00:00:05\';select 1').catch(err => {
          assert.ok((message ? (message.exec(err.message) != null) : (err instanceof sql.RequestError)))
          assert.strictEqual(err.code, 'ETIMEOUT', 'the timeout should have the code ETIMEOUT')

          conn.close()
          done()
        })
      })
    },

    'per-request timeout overrides pool default' (done, driver, message) {
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 15000

      new sql.ConnectionPool(config).connect().then(conn => {
        const req = new sql.Request(conn, { requestTimeout: 1000 })
        req.query('waitfor delay \'00:00:05\';select 1').then(() => {
          conn.close()
          done(new Error('Expected request to timeout'))
        }).catch(err => {
          assert.ok((message ? (message.exec(err.message) != null) : (err instanceof sql.RequestError)))
          assert.strictEqual(err.code, 'ETIMEOUT', 'the timeout should have the code ETIMEOUT')

          conn.close()
          done()
        })
      }).catch(done)
    },

    'per-request timeout does not affect other requests' (done, driver, message) {
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 15000

      new sql.ConnectionPool(config).connect().then(conn => {
        const reqFast = new sql.Request(conn, { requestTimeout: 1000 })
        const reqNormal = new sql.Request(conn)

        return Promise.allSettled([
          reqFast.query('waitfor delay \'00:00:05\';select 1'),
          reqNormal.query('waitfor delay \'00:00:02\';select 1')
        ]).then(([fastResult, normalResult]) => {
          assert.strictEqual(fastResult.status, 'rejected')
          assert.ok((message ? (message.exec(fastResult.reason.message) != null) : (fastResult.reason instanceof sql.RequestError)))
          assert.strictEqual(fastResult.reason.code, 'ETIMEOUT', 'the timeout should have the code ETIMEOUT')
          assert.strictEqual(normalResult.status, 'fulfilled')

          conn.close()
          done()
        })
      }).catch(done)
    },

    'per-request timeout in transaction' (done, driver, message) {
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 15000

      new sql.ConnectionPool(config).connect().then(conn => {
        const tx = new sql.Transaction(conn, { requestTimeout: 1000 })
        tx.begin().then(() => {
          const req = tx.request()
          req.query('waitfor delay \'00:00:05\';select 1').then(() => {
            tx.rollback().catch(() => {}).then(() => {
              conn.close()
              done(new Error('Expected request to timeout'))
            })
          }).catch(err => {
            assert.ok((message ? (message.exec(err.message) != null) : (err instanceof sql.RequestError)))
            assert.strictEqual(err.code, 'ETIMEOUT', 'the timeout should have the code ETIMEOUT')

            tx.rollback().then(() => {
              conn.close()
              done()
            }).catch(() => {
              conn.close()
              done()
            })
          })
        }).catch(err => {
          conn.close()
          done(err)
        })
      }).catch(done)
    },

    'transaction timeout on what is made from the transaction' (made, done, driver, message) {
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 15000

      const DELAY = 'waitfor delay \'00:00:05\';select 1'
      const run = {
        request: tx => new sql.Request(tx).query(DELAY),
        'prepared statement': async tx => {
          const ps = new sql.PreparedStatement(tx)
          await ps.prepare(DELAY)
          try {
            return await ps.execute({})
          } finally {
            await ps.unprepare().catch(() => {})
          }
        }
      }[made]

      new sql.ConnectionPool(config).connect().then(async conn => {
        try {
          const tx = new sql.Transaction(conn, { requestTimeout: 1000 })
          await tx.begin()
          try {
            await assert.rejects(run(tx), err => {
              assert.ok(message ? message.test(err.message) : err instanceof sql.RequestError, `the ${made} should time out after the transaction's request timeout, got: ${err.message}`)
              assert.strictEqual(err.code, 'ETIMEOUT', `the timeout of the ${made} should have the code ETIMEOUT`)
              return true
            }, `the ${made} should time out after the transaction's request timeout`)
          } finally {
            await tx.rollback().catch(() => {})
          }
        } finally {
          await conn.close()
        }
      }).then(() => done(), done)
    },

    'per-request timeout on stored procedure' (done, driver, message) {
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 15000

      new sql.ConnectionPool(config).connect().then(conn => {
        const req = new sql.Request(conn, { requestTimeout: 1000 })
        req.execute('__testDelay').then(() => {
          conn.close()
          done(new Error('Expected request to timeout'))
        }).catch(err => {
          assert.ok((message ? (message.exec(err.message) != null) : (err instanceof sql.RequestError)))
          assert.strictEqual(err.code, 'ETIMEOUT', 'the timeout should have the code ETIMEOUT')

          conn.close()
          done()
        })
      }).catch(done)
    },

    'per-request timeout on prepared statement' (done, driver, message) {
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 15000

      new sql.ConnectionPool(config).connect().then(conn => {
        const ps = new sql.PreparedStatement(conn, { requestTimeout: 1000 })
        ps.prepare('waitfor delay \'00:00:05\';select 1').then(() => {
          ps.execute().then(() => {
            ps.unprepare().catch(() => {}).then(() => {
              conn.close()
              done(new Error('Expected request to timeout'))
            })
          }).catch(err => {
            assert.ok((message ? (message.exec(err.message) != null) : (err instanceof sql.RequestError)))
            assert.strictEqual(err.code, 'ETIMEOUT', 'the timeout should have the code ETIMEOUT')

            ps.unprepare().then(() => {
              conn.close()
              done()
            }).catch(() => {
              conn.close()
              done()
            })
          })
        }).catch(err => {
          conn.close()
          done(err)
        })
      }).catch(done)
    },

    'type validation' (mode, done) {
      const req = new TestRequest()
      req.input('image', sql.VarBinary, 'asdf')
      req[mode]('select * from @image').catch(err => {
        assert.strictEqual(err.message, "Validation failed for parameter 'image'. Invalid buffer.")

        done()
      }).catch(done)
    },

    'repeat calls to connect resolve in order' (connect, done) {
      Promise.all([
        connect().then((pool) => {
          assert.ok(pool.connected, 'Pool not connected')
          return Date.now()
        }),
        connect().then((pool) => {
          assert.ok(pool.connected, 'Pool not connected')
          return Date.now()
        })
      ]).then(([time1, time2]) => {
        assert.ok(time1 <= time2, 'Connections did not resolve in order')
        done()
      }).catch(done)
    },

    'sql.close() during connect keeps the pool global' (config, done) {
      const connecting = sql.connect(config)
      // check the result of sql.close() after the connect, so that afterEach can close the pool if a check fails
      sql.close().then(() => connecting.catch(() => {}).then(() => {
        throw new Error('sql.close() should be refused while the global pool is connecting')
      }), err => connecting.then(pool => {
        assert.ok(err instanceof sql.ConnectionError, 'sql.close() during connect should reject with a ConnectionError')
        assert.strictEqual(err.code, 'ECONNECTING')
        assert.strictEqual(err.message, 'Cannot close a pool while it is connecting')
        return pool
      })).then(pool => {
        return sql.query`select 1 as a`.then(result => {
          assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'sql.query should use the pool sql.close() refused to close')
          return sql.close()
        }).then(() => {
          assert.strictEqual(pool.connected, false, 'the next sql.close() should close that pool')
        })
      }).then(() => done()).catch(done)
    },

    'closing an old global pool leaves its replacement global' (config, done) {
      let first
      sql.connect(config).then(pool => {
        first = pool
        return sql.close()
      }).then(() => sql.connect(config)).then(second => {
        return first.close().then(() => sql.query`select 1 as a`).then(result => {
          assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'sql.query should still use the pool that replaced the closed one')
          assert.strictEqual(second.connected, true, 'closing the old pool should leave the new one connected')
        })
      }).then(() => done()).catch(done)
    },

    'sql.off() of the last handler leaves sql.connect() working' (config, done) {
      const handler = () => {}
      sql.on('error', handler)
      sql.off('error', handler)
      sql.connect(config).then(() => sql.query`select 1 as a`).then(result => {
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'sql.connect() should still work once sql.off() has removed the last error handler')
      }).then(() => done()).catch(done)
    },

    'json parser' (done) {
      const req = new TestRequest()
      req.query("select 1 as 'a.b.c', 2 as 'a.b.d', 3 as 'a.x', 4 as 'a.y' for json path;select 5 as 'a.b.c', 6 as 'a.b.d', 7 as 'a.x', 8 as 'a.y' for json path;with n(n) as (select 1 union all select n  +1 from n where n < 1000) select n from n order by n option (maxrecursion 1000) for json auto;").then(result => {
        assert.deepStrictEqual(result.recordsets[0][0], [{ a: { b: { c: 1, d: 2 }, x: 3, y: 4 } }])
        assert.deepStrictEqual(result.recordsets[1][0], [{ a: { b: { c: 5, d: 6 }, x: 7, y: 8 } }])
        assert.strictEqual(result.recordsets[2][0].length, 1000)

        done()
      }).catch(done)
    },

    'empty json' (done) {
      const req = new TestRequest()
      req.query('declare @tbl table (id int); select * from @tbl for json path').then(result => {
        assert.ok(!result.recordsets[0][0])

        done()
      }).catch(done)
    },

    'chunked json support' (done) {
      const req = new TestRequest()
      req.query("select 1 as val;select 1 as 'a.b.c', 2 as 'a.b.d', 3 as 'a.x', 4 as 'a.y' for json path;select 5 as 'a.b.c', 6 as 'a.b.d', 7 as 'a.x', 8 as 'a.y' for json path;with n(n) as (select 1 union all select n  +1 from n where n < 1000) select n from n order by n option (maxrecursion 1000) for json auto;select 'abc' as val;").then(result => {
        assert.strictEqual(result.recordsets[0][0].val, 1)
        assert.strictEqual(result.recordsets[0].length, 1)
        // assert.strictEqual(result.recordsets[1][0]['JSON_F52E2B61-18A1-11d1-B105-00805F49916B'].length, 39)
        // assert.strictEqual(result.recordsets[2][0]['JSON_F52E2B61-18A1-11d1-B105-00805F49916B'].length, 39)
        // assert.strictEqual(result.recordsets[3][0]['JSON_F52E2B61-18A1-11d1-B105-00805F49916B'].length, 9894)
        assert.strictEqual(result.recordsets[3].length, 1)
        assert.strictEqual(result.recordsets[4][0].val, 'abc')
        assert.strictEqual(result.recordsets[4].length, 1)

        done()
      }).catch(done)
    },

    'chunked xml support' (done) {
      let req = new TestRequest()
      req.query("select 1 as val;select 1 as 'a.b.c', 2 as 'a.b.d', 3 as 'a.x', 4 as 'a.y' for xml path;select 5 as 'a.b.c', 6 as 'a.b.d', 7 as 'a.x', 8 as 'a.y' for xml path;with n(n) as (select 1 union all select n  +1 from n where n < 1000) select n from n order by n option (maxrecursion 1000) for xml auto;select 'abc' as val;").then(result => {
        assert.strictEqual(result.recordsets[0][0].val, 1)
        assert.strictEqual(result.recordsets[0].length, 1)
        assert.strictEqual(result.recordsets[1][0]['XML_F52E2B61-18A1-11d1-B105-00805F49916B'].length, 67)
        assert.strictEqual(result.recordsets[2][0]['XML_F52E2B61-18A1-11d1-B105-00805F49916B'].length, 67)
        assert.strictEqual(result.recordsets[3][0]['XML_F52E2B61-18A1-11d1-B105-00805F49916B'].length, 11893)
        assert.strictEqual(result.recordsets[3].length, 1)
        assert.strictEqual(result.recordsets[4][0].val, 'abc')
        assert.strictEqual(result.recordsets[4].length, 1)

        req = new TestRequest()
        req.execute('__test3').then(result => {
          assert.strictEqual(result.recordset[0]['XML_F52E2B61-18A1-11d1-B105-00805F49916B'].length, 11893)

          done()
        }).catch(done)
      }).catch(done)
    },

    'BigInt parameters' (done) {
      const req = new TestRequest()
      req.input('bignumber', sql.BigInt, '9223372036854775807')
      req.query('INSERT INTO [dbo].[bignumbers] (bignumber) VALUES (@bignumber)')
        .then(() => {
          const req2 = new TestRequest()
          return req2.query('SELECT * FROM [dbo].[bignumbers]')
        })
        .then((result) => {
          assert.strictEqual(result.recordsets.length, 1)
          assert.strictEqual(result.recordset[0].bignumber, '9223372036854775807')
          done()
        })
        .catch(done)
    },

    'BigInt casted types' (done) {
      const req = new TestRequest()
      req.query('SELECT cast(9223372036854775807 AS BigInt) as bignumber').then(result => {
        assert.strictEqual(result.recordset[0].bignumber, '9223372036854775807')
        done()
      }).catch(done)
    },

    'identity columns' (done) {
      // each type an identity column can have, the value of its first row and the type it is
      // described by; a bigint is read as a string, as it is from any other bigint column
      const types = [
        ['tinyint', 'tinyint', 7, sql.TinyInt],
        ['smallint', 'smallint', 709, sql.SmallInt],
        ['int', 'int', 70000, sql.Int],
        ['bigint', 'bigint', '9007199254740993', sql.BigInt],
        ['decimal', 'decimal(10, 0)', 709, sql.Decimal],
        ['numeric', 'numeric(10, 0)', 709, sql.Numeric]
      ]
      // the row of each is read back as it is inserted, and then selected
      const batch = types.map(([name, declaration, value]) => [
        `declare @${name} table (id ${declaration} identity(${value}, 1))`,
        `insert into @${name} output inserted.id default values`,
        `select id from @${name}`
      ].join(';')).join(';')

      const req = new TestRequest()
      req.query(batch).then(result => {
        assert.strictEqual(result.recordsets.length, types.length * 2, 'there should be a recordset for each insert and each select')
        types.forEach(([name, , value, type], index) => {
          for (const recordset of result.recordsets.slice(index * 2, index * 2 + 2)) {
            assert.strictEqual(recordset[0].id, value, `the value of a ${name} identity column should be read as it is from any other ${name} column`)
            assert.strictEqual(recordset.columns.id.type, type, `a ${name} identity column should be described by the type it holds`)
            assert.strictEqual(recordset.columns.id.identity, true, `a ${name} identity column should be marked as one`)
          }
        })
        done()
      }).catch(done)
    },

    'numbers read at full precision' (done) {
      // each value has digits beyond the sixth decimal place, and its text reads back as the same
      // double (the real as the same float32), from a column and from an output parameter alike
      const values = [
        ['f', sql.Float, 'float', 1e-10],
        ['g', sql.Float, 'float', 1.2345678901234567],
        ['r', sql.Real, 'real', Math.fround(1.2345678)],
        ['d', sql.Decimal(38, 10), 'decimal(38, 10)', 1.0123456789],
        ['n', sql.Decimal(38, 10), 'decimal(38, 10)', -1e-10]
      ]
      const req = new TestRequest()
      for (const [name, type] of values) req.output(name, type)
      const sets = values.map(([name, , declaration, value]) => `set @${name} = cast(${value} as ${declaration})`)
      const columns = values.map(([name]) => `@${name} as ${name}`)
      req.query(`${sets.join(';')};select ${columns.join(', ')}`).then(result => {
        for (const [name, , declaration, value] of values) {
          assert.strictEqual(result.recordset[0][name], value, `a ${declaration} column should read ${value} at full precision`)
          assert.strictEqual(result.output[name], value, `a ${declaration} output parameter should read ${value} at full precision`)
        }
        done()
      }).catch(done)
    },

    'dataLength type correction' (done) {
      sql.on('error', err => console.error(err))
      const req = new TestRequest()
      req.query('declare @t1 table (c1 bigint, c2 int);insert into @t1 (c1, c2) values (1, 2);with tt1 as ( select * from @t1 ), tt2 as (select count(c1) as x from tt1) select * from tt2 left outer join tt1 on 1=1').then(result => {
        assert.strictEqual(result.recordset.columns.x.type, sql.Int)
        assert.strictEqual(result.recordset.columns.c1.type, sql.BigInt)
        assert.strictEqual(result.recordset.columns.c2.type, sql.Int)

        done()
      }).catch(done)
    },

    'connection 1' (done, connection) {
      const req = connection.request()
      req.query('select @@SPID as id', (err, result) => {
        if (global.SPIDS[result.recordset[0].id]) return done(new Error('Existing SPID found.'))
        global.SPIDS[result.recordset[0].id] = true
        done(err)
      })
    },

    'connection 2' (done, connection) {
      const req = new sql.Request(connection)
      req.query('select @@SPID as id', (err, result) => {
        if (global.SPIDS[result.recordset[0].id]) return done(new Error('Existing SPID found.'))
        global.SPIDS[result.recordset[0].id] = true
        done(err)
      })
    },

    'global connection' (done) {
      const req = new sql.Request()
      req.query('select @@SPID as id', (err, result) => {
        if (global.SPIDS[result.recordset[0].id]) return done(new Error('Existing SPID found.'))
        global.SPIDS[result.recordset[0].id] = true
        done(err)
      })
    },

    'login failed' (done, message) {
      const config = readConfig()
      config.user = '__notexistinguser__'

      // eslint-disable-next-line no-new
      const conn = new sql.ConnectionPool(config, (err) => {
        assert.strictEqual((message ? (message.exec(err.message) != null) : (err instanceof sql.ConnectionPoolError)), true)
        conn.close()
        done()
      })
    },

    'timeout' (done, message) {
      // eslint-disable-next-line no-new
      const conn = new sql.ConnectionPool({
        user: '...',
        password: '...',
        server: '10.0.0.1',
        connectionTimeout: 1000,
        pool: { idleTimeoutMillis: 500 }
      }, (err) => {
        const isRunningUnderCI = process.env.CI && process.env.CI.toLowerCase() === 'true'
        if (!isRunningUnderCI) {
          // Skipping outside CI as this test relies on a controlled network environment.
          // See discussion at: https://github.com/tediousjs/node-mssql/issues/1277#issuecomment-886638039
          this.skip()
          return
        }

        const match = message.exec(err.message)
        assert.notStrictEqual(match, null, format('Expected timeout error message to match regexp', message, 'but instead received error message:', err.message))

        conn.close()
        done()
      })
    },

    'network error' (done, message) {
      // eslint-disable-next-line no-new
      const conn = new sql.ConnectionPool({
        user: '...',
        password: '...',
        server: '...'
      }, (err) => {
        assert.strictEqual((message ? (message.exec(err.message) != null) : (err instanceof sql.ConnectionPoolError)), true)
        conn.close()
        done()
      })
    },

    'max 10' (done, connection) {
      let countdown = 3
      const complete = () =>
        setTimeout(() => {
          // this must be delayed because destroying connection take some time
          assert.strictEqual(connection.size, 3)
          assert.strictEqual(connection.available, 3)
          assert.strictEqual(connection.pending, 0)
          assert.strictEqual(connection.borrowed, 0)
          done()
        }, 500)

      const r1 = new sql.Request(connection)
      r1.query('select 1 as id', function (err, result) {
        if (err) return done(err)

        assert.strictEqual(result.recordset[0].id, 1)

        if (--countdown === 0) complete()
      })

      const r2 = new sql.Request(connection)
      r2.query('select 2 as id', function (err, result) {
        if (err) return done(err)

        assert.strictEqual(result.recordset[0].id, 2)

        if (--countdown === 0) complete()
      })

      const r3 = new sql.Request(connection)
      r3.query('select 3 as id', function (err, result) {
        if (err) return done(err)

        assert.strictEqual(result.recordset[0].id, 3)

        if (--countdown === 0) complete()
      })
    },

    'max 1' (done, connection) {
      let countdown = 3

      const r1 = new sql.Request(connection)
      r1.query('select 1 as id', function (err, result) {
        if (err) return done(err)

        assert.strictEqual(result.recordset[0].id, 1)

        if (--countdown === 0) done()
      })

      const r2 = new sql.Request(connection)
      r2.query('select 2 as id', function (err, result) {
        if (err) return done(err)

        assert.strictEqual(result.recordset[0].id, 2)

        if (--countdown === 0) done()
      })

      const r3 = new sql.Request(connection)
      r3.query('select 3 as id', function (err, result) {
        if (err) return done(err)

        assert.strictEqual(result.recordset[0].id, 3)

        if (--countdown === 0) done()
      })

      setImmediate(() => {
        assert.strictEqual(connection.size, 1)
        assert.strictEqual(connection.available, 0)
        assert.strictEqual(connection.pending, 3)
        assert.strictEqual(connection.borrowed, 0)
      })
    },

    'interruption' (done, connection1, connection2) {
      let i = 0
      const go = function () {
        if (i++ >= 1) {
          return done(new Error('Stack overflow.'))
        }

        const r3 = new sql.Request(connection2)
        r3.query('select 1', function (err, result) {
          if (err) return done(err)

          assert.strictEqual(connection2.size, 1)
          assert.strictEqual(connection2.available, 1)
          assert.strictEqual(connection2.pending, 0)
          assert.strictEqual(connection2.borrowed, 0)

          done()
        })
      }

      const r1 = new sql.Request(connection2)
      r1.query('select @@spid as session', function (err, result) {
        if (err) return done(err)

        const r2 = new sql.Request(connection1)
        r2.query(`kill ${result.recordset[0].session}`, function (err, result) {
          if (err) return done(err)

          setTimeout(go, 1000)
        })
      })
    },

    'concurrent connections' (done, driver) {
      console.log('')

      let conns = []
      const peak = 500
      let curr = 0

      let mem = process.memoryUsage()
      console.log('rss: %s, heapTotal: %s, heapUsed: %s', mem.rss / 1024 / 1024, mem.heapTotal / 1024 / 1024, mem.heapUsed / 1024 / 1024)

      const connected = function (err) {
        if (err) {
          console.error(err.stack)
          process.exit()
        }

        curr++
        if (curr === peak) {
          mem = process.memoryUsage()
          console.log('rss: %s, heapTotal: %s, heapUsed: %s', mem.rss / 1024 / 1024, mem.heapTotal / 1024 / 1024, mem.heapUsed / 1024 / 1024)

          curr = 0
          Array.from(conns).map((c) =>
            c.close(closed))
        }
      }

      const closed = function () {
        curr++
        if (curr === peak) {
          conns = []
          global.gc()

          process.nextTick(function () {
            mem = process.memoryUsage()
            console.log('rss: %s, heapTotal: %s, heapUsed: %s', mem.rss / 1024 / 1024, mem.heapTotal / 1024 / 1024, mem.heapUsed / 1024 / 1024)

            done()
          })
        }
      }

      __range__(1, peak, true).forEach((i) => {
        const c = new sql.ConnectionPool(readConfig())
        c.connect(connected)
        conns.push(c)
      })
    },

    'concurrent requests' (done, driver) {
      console.log('')

      const config = readConfig()
      config.driver = driver
      config.pool = { min: 0, max: 50 }

      const conn = new sql.ConnectionPool(config)

      conn.connect(function (err) {
        if (err) { return done(err) }

        const requests = []
        const peak = 10000
        let curr = 0

        let mem = process.memoryUsage()
        console.log('rss: %s, heapTotal: %s, heapUsed: %s', mem.rss / 1024 / 1024, mem.heapTotal / 1024 / 1024, mem.heapUsed / 1024 / 1024)

        const completed = function (err, recordset) {
          if (err) {
            console.error(err.stack)
            process.exit()
          }

          assert.strictEqual(recordset[0].num, 123456)
          assert.strictEqual(recordset[0].str, 'asdfasdfasdfasdfasdfasdfasdfasdfasdf')

          curr++
          if (curr === peak) {
            mem = process.memoryUsage()
            console.log('rss: %s, heapTotal: %s, heapUsed: %s', mem.rss / 1024 / 1024, mem.heapTotal / 1024 / 1024, mem.heapUsed / 1024 / 1024)

            assert.strictEqual(conn.pool.getPoolSize(), 50)

            done()
          }
        }

        __range__(1, peak, true).forEach((i) => {
          const r = new sql.Request(conn)
          r.query("select 123456 as num, 'asdfasdfasdfasdfasdfasdfasdfasdfasdf' as str", completed)
          requests.push(r)
        })
      })
    },

    'streaming off' (done) {
      const req = new TestRequest()
      req.query('select * from streaming').then(response => {
        const { recordset } = response

        assert.strictEqual(recordset.length, 32768)

        done()
      }).catch(done)
    },

    'streaming on' (done) {
      let rows = 0

      const req = new TestRequest()
      req.stream = true
      req.query('select * from streaming')
      req.on('error', err => {
        done(err)
      })

      req.on('row', row => rows++)

      req.on('done', function () {
        assert.strictEqual(rows, 32768)
        done()
      })
    },

    'streaming pause' (done) {
      let rows = 0

      const req = new TestRequest()
      req.stream = true
      req.query('select * from streaming')
      req.on('error', (err) => {
        if (err.code !== 'ECANCEL') {
          req.cancel()
          done(err)
        }
      })

      req.on('row', row => {
        rows++
        if (rows >= 10) {
          req.pause()
          // cancel the request in 1 second to give time for any more rows to come in
          setTimeout(() => {
            req.cancel()
            assert.strictEqual(rows, 10)
            done()
          }, 1000)
        }
      })
    },

    'a cancelled stream emits done event' (done) {
      let rows = 0

      const req = new TestRequest()
      req.stream = true
      req.query('select * from streaming')
      req.on('error', (err) => {
        if (err.code !== 'ECANCEL') {
          req.cancel()
          done(err)
        }
      })

      req.on('done', () => {
        done()
      })

      req.on('row', row => {
        rows++
        if (rows >= 10) {
          req.cancel()
        }
      })
    },

    'a cancelled paused stream emits done event' (done) {
      let rows = 0

      const req = new TestRequest()
      req.stream = true
      req.query('select * from streaming')
      req.on('error', (err) => {
        if (err.code !== 'ECANCEL') {
          req.cancel()
          done(err)
        }
      })

      req.on('done', () => {
        done()
      })

      req.on('row', row => {
        rows++
        if (rows >= 10) {
          req.pause()
          req.cancel()
        }
      })
    },

    'streaming resume' (done) {
      let rows = 0
      let started = false

      const req = new TestRequest()
      req.stream = true
      req.pause()
      req.query('select * from streaming')
      req.on('error', (err) => {
        if (err.code !== 'ECANCEL') {
          req.cancel()
          clearTimeout(timeout)
          done(err)
        }
      })

      // start the request after 1 second
      const timeout = setTimeout(() => {
        assert.ok(!started)
        assert.strictEqual(rows, 0)
        started = true
        req.resume()
      }, 1000)

      req.on('row', row => {
        assert.ok(started, 'row event received before stream resumed')
        rows++
        if (rows >= 10) {
          req.pause()
          req.cancel()
          assert.strictEqual(rows, 10)
          done()
        }
      })
    },

    'streaming rowsaffected' (done) {
      const req = new TestRequest()
      req.stream = true
      req.query('update rowsaffected_test set a = a')
      req.on('error', (err) => {
        if (err.code !== 'ECANCEL') {
          req.cancel()
          done(err)
        }
      })

      req.on('rowsaffected', (rowsAffected) => {
        assert.strictEqual(rowsAffected, 7)
        done()
      })
    },

    'streaming rowsaffected in stored procedure' (done) {
      const req = new TestRequest()
      req.stream = true
      req.execute('__testRowsAffected')
      req.on('error', (err) => {
        if (err.code !== 'ECANCEL') {
          req.cancel()
          done(err)
        }
      })

      req.on('rowsaffected', (rowsAffected) => {
        assert.strictEqual(rowsAffected, 7)
        done()
      })
    },

    'streaming trailing rows' (done) {
      let rows = 0
      const req = new TestRequest()
      req.stream = true
      req.query('select top 102 * from streaming')
      req.on('error', (err) => {
        if (err.code !== 'ECANCEL') {
          req.cancel()
          done(err)
        }
      })

      req.on('row', row => {
        rows++
        if (rows >= 102) {
          assert.strictEqual(rows, 102)
        }
      })
      req.on('done', () => {
        assert.strictEqual(rows, 102)
        done()
      })
    },

    'streaming with duplicate output column names' (done) {
      const result = []
      const recordsets = []
      const req = new TestRequest()
      req.stream = true
      req.arrayRowMode = true
      req.query('select top 2 text, \'test output\' as text from streaming')
      req.on('error', err => {
        done(err)
      })

      req.on('recordset', recordset => recordsets.push(recordset))

      req.on('row', row => result.push(row))

      req.on('done', function () {
        assert.strictEqual(recordsets.length, 1)
        assert.ok(recordsets[0] instanceof Array)
        assert.strictEqual(recordsets[0][0].index, 0)
        assert.strictEqual(recordsets[0][0].name, 'text')
        assert.strictEqual(recordsets[0][1].index, 1)
        assert.strictEqual(recordsets[0][1].name, 'text')
        assert.strictEqual(result.length, 2)
        done()
      })
    },

    'streaming an error that ends the batch' (done) {
      // msnodesqlv8 emits no 'done' after an error that ends the batch: the stream still has
      // to report the error, then complete once and give its connection back. The pool is the
      // test's own, so that no other test's connection is out while it is checked
      const config = readConfig()
      config.driver = driver

      new sql.ConnectionPool(config).connect().then(conn => {
        const errors = []
        let completed = 0

        const req = new sql.Request(conn)
        req.stream = true
        req.on('error', err => errors.push(err))
        req.on('done', () => {
          if (completed++) return
          setImmediate(() => {
            try {
              assert.strictEqual(completed, 1, 'the stream should complete once')
              assert.strictEqual(errors.length, 1, 'the error should be streamed once')
              assert.ok(errors[0] instanceof sql.RequestError, `the error should be a RequestError, got ${errors[0].constructor.name}`)
              assert.strictEqual(errors[0].code, 'EREQUEST', 'the error should be a request error')
              assert.strictEqual(conn.pool.numUsed(), 0, 'the pool should have every connection back')
            } catch (e) {
              return conn.close().then(() => done(e), () => done(e))
            }
            conn.close().then(() => done(), done)
          })
        })
        req.query('select * from notexistingtable')
      }).catch(done)
    },

    'streaming a request timeout' (done, driver, message) {
      // a timeout ends the batch on an error like any other, which is when a stream is most
      // likely to be left waiting for a 'done' that never comes
      const config = readConfig()
      config.driver = driver
      config.requestTimeout = 1000 // note: msnodesqlv8 doesn't support timeouts less than 1 second

      new sql.ConnectionPool(config).connect().then(conn => {
        const errors = []
        let completed = 0

        const req = new sql.Request(conn)
        req.stream = true
        req.on('error', err => errors.push(err))
        req.on('done', () => {
          if (completed++) return
          setImmediate(() => {
            try {
              assert.strictEqual(completed, 1, 'the stream should complete once')
              assert.strictEqual(errors.length, 1, 'the timeout should be streamed once')
              assert.ok(message ? message.test(errors[0].message) : errors[0] instanceof sql.RequestError,
                `the error should be the timeout, got ${errors[0].constructor.name}: ${errors[0].message}`)
              assert.strictEqual(errors[0].code, 'ETIMEOUT', 'the streamed timeout should have the code ETIMEOUT')
              assert.strictEqual(conn.pool.numUsed(), 0, 'the pool should have every connection back')
            } catch (e) {
              return conn.close().then(() => done(e), () => done(e))
            }
            conn.close().then(() => done(), done)
          })
        })
        req.query('waitfor delay \'00:00:05\';select 1')
      }).catch(done)
    },

    'cancelling a stream held back while its query moves on to its first result set' (done) {
      // a stream paused before its query runs, as toReadableStream() leaves it, and cancelled once
      // msnodesqlv8 has moved on from a statement with no result set: the server has sent that
      // statement's row count, so msnodesqlv8 is reading on when the cancel arrives, and freeing
      // the statement then can crash the process. With one connection in the pool, the query that
      // follows the stream runs on the connection the stream had
      const config = readConfig()
      config.driver = driver
      config.pool = { max: 1, min: 0 }
      let timer
      let held = false

      const pool = new sql.ConnectionPool(config)
      pool.connect().then(() => new Promise((resolve, reject) => {
        const errors = []
        const rows = []
        const req = new sql.Request(pool)
        req.stream = true
        req.on('error', err => errors.push(err.code))
        req.on('row', row => rows.push(row))
        timer = setTimeout(() => {
          held = true
          reject(new Error('the cancelled stream should complete'))
        }, 10000)
        req.once('done', () => {
          clearTimeout(timer)
          resolve({ errors, rows })
        })
        req.pause()
        req.query('set nocount off; declare @t table (a int); insert @t values (1); raiserror(\'flush\', 0, 1) with nowait; waitfor delay \'00:00:02\'; select 1 as a')
        setTimeout(() => req.cancel(), 500)
      })).then(({ errors, rows }) => {
        assert.deepStrictEqual(errors, ['ECANCEL'], 'the stream should end as cancelled')
        assert.deepStrictEqual(rows, [], 'no row should be streamed')
        return new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            held = true
            reject(new Error('the next query on the connection should run'))
          }, 5000)
          pool.request().query('select 1 as a').then(resolve, reject)
        })
      }).then(result => {
        clearTimeout(timer)
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'the next query should return its result')
        return pool.close()
      }).then(() => done(), err => {
        clearTimeout(timer)
        // a connection that is held up cannot be closed either, so the pool is left as it is
        if (held) return done(err)
        pool.close().then(() => done(err), () => done(err))
      })
    },

    'resuming a stream held back while its query executes' (failing, done) {
      // a stream paused before its query runs, as toReadableStream() leaves it, and read while
      // the query still executes: msnodesqlv8 fetches from the query at once, which can fail with a
      // 'Function sequence error' (HY010), lose the error the query raises, or crash the process
      const rows = []
      const errors = []
      const req = new sql.Request()
      req.stream = true
      req.on('row', row => rows.push(row))
      req.on('error', err => errors.push(err))
      req.once('done', () => {
        try {
          if (failing) {
            assert.deepStrictEqual(errors.map(e => e.number), [208], `only the error the query raised should be streamed, not: ${errors.map(e => e.message).join(' / ')}`)
            assert.deepStrictEqual(rows, [], 'no row should be streamed')
          } else {
            assert.deepStrictEqual(errors.map(e => e.message), [], 'no error should be streamed')
            assert.deepStrictEqual(rows, [{ a: 1 }], 'the row should be streamed once')
          }
          done()
        } catch (e) {
          done(e)
        }
      })
      req.pause()
      req.query(failing
        ? 'waitfor delay \'00:00:01\'; select * from notexistingtable'
        : 'waitfor delay \'00:00:01\'; select 1 as a')
      setTimeout(() => req.resume(), 300)
    },

    'cancelling a stream held back while its query executes' (done) {
      // a stream paused before its query runs, as toReadableStream() leaves it, read while the query
      // executes and then cancelled: the query stays held back until its first result set, and is
      // cancelled there. With one connection in the pool, the query that follows the stream runs on
      // the connection the stream had
      const config = readConfig()
      config.driver = driver
      config.pool = { max: 1, min: 0 }
      let timer
      let held = false

      const pool = new sql.ConnectionPool(config)
      pool.connect().then(() => new Promise(resolve => {
        const errors = []
        const rows = []
        const req = new sql.Request(pool)
        req.stream = true
        req.on('error', err => errors.push(err.code))
        req.on('row', row => rows.push(row))
        req.once('done', () => resolve({ errors, rows }))
        req.pause()
        req.query('waitfor delay \'00:00:01\'; select 1 as a')
        setTimeout(() => req.resume(), 200)
        setTimeout(() => req.cancel(), 400)
      })).then(({ errors, rows }) => {
        assert.deepStrictEqual(errors, ['ECANCEL'], 'the stream should end as cancelled')
        assert.deepStrictEqual(rows, [], 'no row should be streamed')
        return new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            held = true
            reject(new Error('the next query on the connection should run'))
          }, 5000)
          pool.request().query('select 1 as a').then(resolve, reject)
        })
      }).then(result => {
        clearTimeout(timer)
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'the next query should return its result')
        return pool.close()
      }).then(() => done(), err => {
        clearTimeout(timer)
        // a connection that is held up cannot be closed either, so the pool is left as it is
        if (held) return done(err)
        pool.close().then(() => done(err), () => done(err))
      })
    },

    'cancelling a request twice as soon as it is sent' (stream, cancels, done) {
      // msnodesqlv8 6 takes one cancel per query and refuses any other, while the one it took goes on
      // to end the query. msnodesqlv8 < 5.6 cancels only a paused query, and lets any other run to
      // the end. With one connection in the pool, the query that follows runs on the connection the
      // request had
      const config = readConfig()
      config.driver = driver
      config.pool = { max: 1, min: 0 }
      let timer
      let held = false

      const pool = new sql.ConnectionPool(config)
      pool.connect().then(() => new Promise((resolve, reject) => {
        const errors = []
        const req = new sql.Request(pool)
        timer = setTimeout(() => {
          held = true
          reject(new Error('the cancelled request should settle'))
        }, 10000)
        const settle = outcome => {
          clearTimeout(timer)
          resolve(outcome)
        }
        if (stream) {
          req.stream = true
          req.on('error', err => errors.push(err.code))
          req.once('done', () => settle(errors))
          req.pause()
          req.query('waitfor delay \'00:00:02\'; select 1 as a')
        } else {
          req.query('waitfor delay \'00:00:02\'; select 1 as a').then(() => settle([]), err => settle([err.code]))
        }
        // as soon as the driver has the query
        const cancelTwice = () => {
          if (!req._currentRequest) return setImmediate(cancelTwice)
          req.cancel()
          req.cancel()
        }
        cancelTwice()
      })).then(errors => {
        if (cancels) {
          // a cancel that lands as the batch starts can have SQL Server report the batch as aborted
          // first
          assert.strictEqual(errors[errors.length - 1], 'ECANCEL', 'the request should end as cancelled')
          assert.strictEqual(errors.filter(code => code === 'ECANCEL').length, 1, 'the cancel should be reported once')
        } else {
          assert.deepStrictEqual(errors, [], 'a request that cannot be cancelled should run to the end')
        }
        return new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            held = true
            reject(new Error('the next query on the connection should run'))
          }, 5000)
          pool.request().query('select 1 as a').then(resolve, reject)
        })
      }).then(result => {
        clearTimeout(timer)
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'the next query should return its result')
        return pool.close()
      }).then(() => done(), err => {
        clearTimeout(timer)
        // a connection that is held up cannot be closed either, so the pool is left as it is
        if (held) return done(err)
        pool.close().then(() => done(err), () => done(err))
      })
    },

    'pausing and resuming a stream once it is over' (ending, done) {
      // msnodesqlv8 does not check that a query is still running when it is paused or resumed,
      // and can put one that has ended back on its connection's work queue, where it holds up
      // whatever that connection runs next. With one connection in the pool, the query that
      // follows the stream runs on the connection the stream had
      const config = readConfig()
      config.driver = driver
      config.pool = { max: 1, min: 0 }
      const queries = {
        completed: 'select 1 as a union all select 2',
        failed: 'select * from notexistingtable',
        cancelled: 'select * from streaming'
      }
      const endings = { completed: [], failed: ['EREQUEST'], cancelled: ['ECANCEL'] }
      let timer
      let held = false

      const pool = new sql.ConnectionPool(config)
      pool.connect().then(() => new Promise(resolve => {
        const errors = []
        let rows = 0
        const req = new sql.Request(pool)
        req.stream = true
        // as a stream that is still being read when the error arrives resumes the request
        req.on('error', err => {
          errors.push(err.code)
          req.pause()
          req.resume()
        })
        req.on('row', () => {
          if (ending === 'cancelled' && ++rows === 10) {
            req.pause()
            req.cancel()
          }
        })
        req.once('done', () => {
          req.pause()
          req.resume()
          // and again once the driver has released the statement: msnodesqlv8 can take a query
          // that is put back on the queue before then off it again as it releases the statement.
          // Were the release to take longer, the test would only stop telling the bug apart
          setTimeout(() => {
            req.pause()
            req.resume()
            resolve(errors)
          }, 200)
        })
        req.query(queries[ending])
      })).then(errors => {
        assert.deepStrictEqual(errors, endings[ending], `the stream should end as ${ending}`)
        return new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            held = true
            reject(new Error('the next query on the connection should run'))
          }, 5000)
          pool.request().query('select 1 as a').then(resolve, reject)
        })
      }).then(result => {
        clearTimeout(timer)
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'the next query should return its result')
        return pool.close()
      }).then(() => done(), err => {
        clearTimeout(timer)
        // a connection that is held up cannot be closed either, so the pool is left as it is
        if (held) return done(err)
        pool.close().then(() => done(err), () => done(err))
      })
    },

    'cancelling a stream and then pausing it' (pauseAt, cancelsRunningQueries, done) {
      // a stream cancelled while it flows, and paused straight after or a few rows later, as the
      // stream it is piped into can pause it: msnodesqlv8 6.0.0 to 6.2.0 never end a query that is
      // paused once it has been sent a cancel, and the query keeps its connection. With one
      // connection in the pool, not checked when it is lent out again, the query that follows the
      // stream runs on the connection the stream had. A driver that cannot cancel a running query
      // lets the stream run to its end once it is resumed
      const config = readConfig()
      config.driver = driver
      config.pool = { max: 1, min: 0 }
      config.validateConnection = false
      let timer
      let held = false

      const pool = new sql.ConnectionPool(config)
      pool.connect().then(() => new Promise((resolve, reject) => {
        const errors = []
        let rows = 0
        const req = new sql.Request(pool)
        req.stream = true
        req.on('error', err => errors.push(err.code))
        req.on('row', () => {
          if (++rows === 10) req.cancel()
          if (rows === pauseAt) {
            req.pause()
            if (!cancelsRunningQueries) setTimeout(() => req.resume(), 200)
          }
        })
        timer = setTimeout(() => reject(new Error('the cancelled stream should complete')), 10000)
        req.once('done', () => {
          clearTimeout(timer)
          resolve({ errors, rows })
        })
        req.query('select top 300 a.object_id from sys.all_objects a cross join sys.all_objects b')
      })).then(({ errors, rows }) => {
        if (cancelsRunningQueries) {
          assert.deepStrictEqual(errors, ['ECANCEL'], 'the stream should end as cancelled')
        } else {
          assert.deepStrictEqual(errors, [], 'a cancel the driver refuses should not be streamed as an error')
          assert.strictEqual(rows, 300, 'the stream should run to its end')
        }
        return new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            held = true
            reject(new Error('the next query on the connection should run'))
          }, 5000)
          pool.request().query('select 1 as a').then(resolve, reject)
        })
      }).then(result => {
        clearTimeout(timer)
        assert.deepStrictEqual(result.recordset, [{ a: 1 }], 'the next query should return its result')
        return pool.close()
      }).then(() => done(), err => {
        clearTimeout(timer)
        // a connection that is held up cannot be closed either, so the pool is left as it is
        if (held) return done(err)
        pool.close().then(() => done(err), () => done(err))
      })
    },

    'new Table' (done) {
      const tvp = new MSSQLTestType()
      tvp.rows.add('asdf', 15)

      const req = new TestRequest()
      req.input('tvp', tvp)
      req.execute('__test7').then(result => {
        assert.strictEqual(result.recordsets[0].length, 1)
        assert.strictEqual(result.recordsets[0][0].a, 'asdf')
        assert.strictEqual(result.recordsets[0][0].b, 15)

        done()
      }).catch(done)
    },

    'new Table with string columns without a length' (done) {
      const tvp = new sql.Table('dbo.MSSQLTestMaxType')
      tvp.columns.add('n', sql.NVarChar)
      tvp.columns.add('v', sql.VarChar)
      tvp.columns.add('vb', sql.VarBinary)
      tvp.rows.add('asdf', 'asdf', Buffer.from('asdf'))

      const req = new TestRequest()
      req.input('tvp', tvp)
      req.execute('__testMaxType').then(result => {
        assert.strictEqual(result.recordsets[0].length, 1, 'the table should come back with its one row')
        assert.strictEqual(result.recordsets[0][0].n, 'asdf', 'an nvarchar column should round-trip')
        assert.strictEqual(result.recordsets[0][0].v, 'asdf', 'a varchar column should round-trip')
        assert.deepStrictEqual(result.recordsets[0][0].vb, Buffer.from('asdf'), 'a varbinary column should round-trip')
        done()
      }).catch(done)
    },

    'Recordset.toTable()' (done) {
      const req = new TestRequest()
      req.query('select \'asdf\' as a, 15 as b').then(result => {
        const tvp = result.recordset.toTable('dbo.MSSQLTestType')

        const req2 = new TestRequest()
        req2.input('tvp', tvp)
        req2.execute('__test7').then(result => {
          assert.strictEqual(result.recordsets[0].length, 1)
          assert.strictEqual(result.recordsets[0][0].a, 'asdf')
          assert.strictEqual(result.recordsets[0][0].b, 15)

          done()
        }).catch(done)
      }).catch(done)
    },

    'Recordset.toTable() from existing' (done) {
      const req = new TestRequest()
      req.query('select a, b, c from tvp_test').then(result => {
        const tvp = result.recordset.toTable('#tvp_test')

        assert.strictEqual(tvp.columns[1].nullable, true, 'the nullable property is not set as true')
        assert.strictEqual(tvp.columns[0].identity, true, 'the identity property is not set as true')

        // note: msnodesqlv8 does not provide the readOnly column metadata
        if (driver !== 'msnodesqlv8') {
          assert.strictEqual(tvp.columns[2].readOnly, true, 'the readOnly property is not set as true')
        }

        done()
      }).catch(done)
    }
  }
}

function __range__ (left, right, inclusive) {
  const range = []
  const ascending = left < right
  const end = !inclusive ? right : ascending ? right + 1 : right - 1
  for (let i = left; ascending ? i < end : i > end; ascending ? i++ : i--) {
    range.push(i)
  }
  return range
}
