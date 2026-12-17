'use strict'

const assert = require('node:assert')
const useTimeZone = require('./time-zone')

module.exports = (sql, driver) => {
  return {
    'time' (utc, done) {
      const req = new sql.Request()
      req.query("declare @t time(1) = null;select convert(time(0), '23:59:59.999999999') as t1, convert(time(4), '23:59:59.999999999') as t2, convert(time(7), '23:59:59.999999999') as t3, @t as t4").then(result => {
        if (utc) {
          assert.strictEqual(+result.recordset[0].t1, new Date(Date.UTC(1970, 0, 1, 23, 59, 59)).getTime())
          assert.strictEqual(+result.recordset[0].t2, new Date(Date.UTC(1970, 0, 1, 23, 59, 59, 999)).getTime())
          assert.strictEqual(+result.recordset[0].t3, new Date(Date.UTC(1970, 0, 1, 23, 59, 59, 999)).getTime())
        } else {
          assert.strictEqual(+result.recordset[0].t1, new Date(1970, 0, 1, 23, 59, 59).getTime())
          assert.strictEqual(+result.recordset[0].t2, new Date(1970, 0, 1, 23, 59, 59, 999).getTime())
          assert.strictEqual(+result.recordset[0].t3, new Date(1970, 0, 1, 23, 59, 59, 999).getTime())
        }

        assert.strictEqual(result.recordset[0].t4, null)
        assert.strictEqual(result.recordset[0].t1.nanosecondsDelta, 0)
        assert.strictEqual(result.recordset[0].t2.nanosecondsDelta, 0.0009)
        assert.strictEqual(result.recordset[0].t3.nanosecondsDelta, 0.0009999)

        if (driver === 'tedious') {
          assert.strictEqual(result.recordset.columns.t1.scale, 0)
          assert.strictEqual(result.recordset.columns.t2.scale, 4)
          assert.strictEqual(result.recordset.columns.t3.scale, 7)
          assert.strictEqual(result.recordset.columns.t4.scale, 1)
        }

        done()
      }).catch(done)
    },

    'time as parameter' (utc, done) {
      let time
      if (utc) {
        time = new Date(Date.UTC(2014, 0, 1, 23, 59, 59, 999))
      } else {
        time = new Date(2014, 0, 1, 23, 59, 59, 999)
      }

      time.nanosecondDelta = 0.0009999

      const req = new sql.Request()
      req.input('t1', sql.Time, time)
      req.input('t2', sql.Time, null)
      req.query('select @t1 as t1, @t2 as t2, convert(varchar, @t1, 126) as t3').then(result => {
        if (utc) {
          assert.strictEqual(+result.recordset[0].t1, new Date(Date.UTC(1970, 0, 1, 23, 59, 59, 999)).getTime())
        } else {
          assert.strictEqual(+result.recordset[0].t1, new Date(1970, 0, 1, 23, 59, 59, 999).getTime())
        }

        assert.strictEqual(result.recordset[0].t2, null)

        if (driver === 'tedious') {
          assert.strictEqual(result.recordset[0].t3, '23:59:59.9999999')
          assert.strictEqual(result.recordset[0].t1.nanosecondsDelta, 0.0009999) // msnodesql cant pass nanoseconds
          assert.strictEqual(result.recordset.columns.t1.scale, 7)
        }

        done()
      }).catch(done)
    },

    'date' (utc, done) {
      const req = new sql.Request()
      req.query("select convert(date, '2014-01-01') as d1").then(result => {
        if (utc) {
          assert.strictEqual(+result.recordset[0].d1, new Date(Date.UTC(2014, 0, 1)).getTime())
        } else {
          assert.strictEqual(+result.recordset[0].d1, new Date(2014, 0, 1).getTime())
        }

        done()
      }).catch(done)
    },

    'date as parameter' (utc, done) {
      let date
      if (utc) {
        date = new Date(Date.UTC(2014, 1, 14))
      } else {
        date = new Date(2014, 1, 14)
      }

      const req = new sql.Request()
      req.input('d1', sql.Date, date)
      req.input('d2', sql.Date, null)
      req.query('select @d1 as d1, @d2 as d2, convert(varchar, @d1, 126) as d3').then(result => {
        if (utc) {
          assert.strictEqual(+result.recordset[0].d1, new Date(Date.UTC(2014, 1, 14)).getTime())
        } else {
          assert.strictEqual(+result.recordset[0].d1, new Date(2014, 1, 14).getTime())
        }

        assert.strictEqual(result.recordset[0].d2, null)
        assert.strictEqual(result.recordset[0].d3, '2014-02-14')

        done()
      }).catch(done)
    },

    'datetime' (utc, done) {
      const req = new sql.Request()
      req.query("select convert(datetime, '2014-02-14 22:59:59') as dt1").then(result => {
        if (utc) {
          assert.strictEqual(+result.recordset[0].dt1, new Date(Date.UTC(2014, 1, 14, 22, 59, 59)).getTime())
        } else {
          assert.strictEqual(+result.recordset[0].dt1, new Date(2014, 1, 14, 22, 59, 59).getTime())
        }

        done()
      }).catch(done)
    },

    'datetime as parameter' (utc, done) {
      const date = new Date(Date.UTC(2014, 1, 14, 22, 59, 59))

      const req = new sql.Request()
      req.input('dt1', sql.DateTime, date)
      req.input('dt2', sql.DateTime, null)
      req.query('select @dt1 as dt1, @dt2 as dt2').then(result => {
        assert.strictEqual(+result.recordset[0].dt1, date.getTime())
        assert.strictEqual(result.recordset[0].dt2, null)

        done()
      }).catch(done)
    },

    'datetime2' (utc, done) {
      const req = new sql.Request()
      req.query("select convert(datetime2(7), '1111-02-14 22:59:59.9999999') as dt1").then(result => {
        if (utc) {
          assert.strictEqual(+result.recordset[0].dt1, new Date(Date.UTC(1111, 1, 14, 22, 59, 59, 999)).getTime())
        } else {
          assert.strictEqual(+result.recordset[0].dt1, new Date(1111, 1, 14, 22, 59, 59, 999).getTime())
        }

        assert.strictEqual(result.recordset[0].dt1.nanosecondsDelta, 0.0009999)

        if (driver === 'tedious') {
          assert.strictEqual(result.recordset.columns.dt1.scale, 7)
        }

        done()
      }).catch(done)
    },

    'datetime2 as parameter' (utc, done) {
      const date = new Date(2014, 1, 14, 22, 59, 59, 999)
      date.nanosecondDelta = 0.0009999

      const req = new sql.Request()
      req.input('dt1', sql.DateTime2, date)
      req.input('dt2', sql.DateTime2, null)
      req.query('select @dt1 as dt1, @dt2 as dt2, convert(varchar, @dt1, 126) as dt3').then(result => {
        assert.strictEqual(+result.recordset[0].dt1, date.getTime())
        assert.strictEqual(result.recordset[0].dt2, null)

        if (driver === 'tedious') {
          assert.strictEqual(result.recordset[0].dt1.nanosecondsDelta, 0.0009999) // msnodesql cant pass nanoseconds
          assert.strictEqual(result.recordset.columns.dt1.scale, 7)

          if (utc) {
            assert.strictEqual(result.recordset[0].dt3, date.toISOString().replace('Z', 9999))
          } else {
            assert.strictEqual(result.recordset[0].dt3, '2014-02-14T22:59:59.9999999')
          }
        }

        done()
      }).catch(done)
    },

    'datetimeoffset' (utc, done) {
      const req = new sql.Request()
      req.query("select convert(datetimeoffset(7), '2014-02-14 22:59:59.9999999 +05:00') as dto1, convert(datetimeoffset(7), '2014-02-14 17:59:59.9999999 +00:00') as dto2").then(result => {
        // console.log result.recordset[0]
        // console.log new Date(Date.UTC(2014, 1, 14, 22, 59, 59, 999))

        assert.strictEqual(+result.recordset[0].dto1, new Date(Date.UTC(2014, 1, 14, 17, 59, 59, 999)).getTime())
        assert.strictEqual(+result.recordset[0].dto2, new Date(Date.UTC(2014, 1, 14, 17, 59, 59, 999)).getTime())
        assert.strictEqual(result.recordset[0].dto1.nanosecondsDelta, 0.0009999) // msnodesql cant pass nanoseconds

        if (driver === 'tedious') {
          assert.strictEqual(result.recordset.columns.dto1.scale, 7)
          assert.strictEqual(result.recordset.columns.dto2.scale, 7)
        }

        done()
      }).catch(done)
    },

    'datetimeoffset as parameter' (utc, done) {
      const req = new sql.Request()
      req.input('dto1', sql.DateTimeOffset, new Date(2014, 1, 14, 11, 59, 59))
      req.input('dto2', sql.DateTimeOffset, new Date(Date.UTC(2014, 1, 14, 11, 59, 59)))
      req.input('dto3', sql.DateTimeOffset, null)
      req.query('select @dto1 as dto1, @dto2 as dto2, @dto3 as dto3').then(result => {
        assert.strictEqual(+result.recordset[0].dto1, new Date(2014, 1, 14, 11, 59, 59).getTime())
        assert.strictEqual(+result.recordset[0].dto2, new Date(Date.UTC(2014, 1, 14, 11, 59, 59)).getTime())
        assert.strictEqual(result.recordset[0].dto3, null)

        if (driver === 'tedious') {
          assert.strictEqual(result.recordset.columns.dto1.scale, 7)
        }

        done()
      }).catch(done)
    },

    'smalldatetime' (utc, done) {
      const req = new sql.Request()
      req.query("select convert(datetime, '2014-02-14 22:59:59') as dt1").then(result => {
        if (utc) {
          assert.strictEqual(+result.recordset[0].dt1, new Date(Date.UTC(2014, 1, 14, 22, 59, 59)).getTime())
        } else {
          assert.strictEqual(+result.recordset[0].dt1, new Date(2014, 1, 14, 22, 59, 59).getTime())
        }

        done()
      }).catch(done)
    },

    'smalldatetime as parameter' (utc, done) {
      const date = new Date(2014, 1, 14, 22, 59)

      const req = new sql.Request()
      req.input('dt1', sql.SmallDateTime, date)
      req.input('dt2', sql.SmallDateTime, null)
      req.query('select @dt1 as dt1, @dt2 as dt2').then(result => {
        assert.strictEqual(+result.recordset[0].dt1, date.getTime())
        assert.strictEqual(result.recordset[0].dt2, null)

        done()
      }).catch(done)
    },

    // With tedious, batch() writes Date parameters into the SQL text as literals, so the server
    // has to parse each one. The server has to store what query() stores for the same value.
    'dates as batch parameters' (utc, done) {
      // The local fields differ from the UTC fields only away from UTC, so the test moves to
      // New York (west of UTC) to check useUTC: false where the tests run in UTC too.
      const restoreTimeZone = useTimeZone('America/New_York')
      const finish = err => {
        restoreTimeZone()
        done(err)
      }

      const at = (iso, nanosecondDelta) => {
        const date = new Date(iso)
        if (nanosecondDelta != null) date.nanosecondDelta = nanosecondDelta
        return date
      }
      // [name, type, value, what the server stores with useUTC: true]
      const cases = [
        ['subMicrosecond', sql.DateTime2(7), at('2026-01-01T00:00:00.000Z', 0.0000001), '2026-01-01 00:00:00.0000001'],
        ['floatDrift', sql.DateTime2(7), at('2026-01-01T00:00:00.001Z', 0.0002532), '2026-01-01 00:00:00.0012532'],
        ['scale0', sql.DateTime2(0), at('2026-01-01T00:00:00.999Z', 0.0009999), '2026-01-01 00:00:01'],
        ['round3', sql.DateTime2(3), at('2026-01-01T00:00:00.001Z', 0.0009), '2026-01-01 00:00:00.002'],
        ['round0', sql.DateTime2(0), at('2026-01-01T00:00:00.900Z'), '2026-01-01 00:00:01'],
        ['threeDigitYear', sql.DateTime2(7), at('0500-06-15T12:00:00.000Z'), '0500-06-15 12:00:00.0000000'],
        // midday, so the date is in year 1 in every time zone
        ['firstYear', sql.Date, at('0001-01-01T12:00:00.000Z'), '0001-01-01'],
        ['lateEvening', sql.Date, at('2026-01-02T03:30:00.000Z'), '2026-01-02'],
        ['time', sql.Time(7), at('1970-01-01T23:59:59.999Z', 0.0009999), '23:59:59.9999999'],
        ['timeRound0', sql.Time(0), at('1970-01-01T10:00:00.600Z'), '10:00:01'],
        ['offset', sql.DateTimeOffset(7), at('2026-01-01T00:00:00.000Z', 0.0000001), '2026-01-01 00:00:00.0000001 +00:00'],
        ['datetime', sql.DateTime, at('2026-01-01T00:00:00.123Z'), '2026-01-01 00:00:00.123'],
        ['datetimeDelta', sql.DateTime, at('2026-01-01T00:00:00.123Z', 0.0004567), '2026-01-01 00:00:00.123'],
        ['datetimeRound', sql.DateTime, at('2026-01-01T00:00:00.005Z'), '2026-01-01 00:00:00.007'],
        ['smalldatetime', sql.SmallDateTime, at('2026-01-01T10:00:45.123Z', 0.0004), '2026-01-01 10:00:00.000']
      ]

      // query() keeps the local offset of a datetimeoffset and batch() writes +00:00, so the
      // instants are compared
      const select = cases.map(([name]) => name === 'offset'
        ? `convert(nvarchar(40), switchoffset(@${name}, '+00:00'), 121) as ${name}`
        : `convert(nvarchar(40), @${name}, 121) as ${name}`).join(', ')
      const run = mode => {
        const req = new sql.Request()
        for (const [name, type, value] of cases) req.input(name, type, value)
        return req[mode](`select ${select}`).then(result => result.recordset[0])
      }

      Promise.all([run('query'), run('batch')]).then(([query, batch]) => {
        for (const [name, , , expected] of cases) {
          assert.strictEqual(batch[name], query[name], `@${name} should reach the server through batch() as it does through query()`)
          if (utc) {
            assert.strictEqual(batch[name], expected, `@${name} should reach the server as ${expected}`)
          }
        }
      }).then(() => finish(), finish)
    },

    // The server reads some date and time literals in the order that the DATEFORMAT of the
    // session gives. A dmy session must still store 2 January, as query() does.
    'dates as batch parameters with a dmy DATEFORMAT' (done) {
      const cases = [
        ['datetime', sql.DateTime, new Date('2026-01-02T10:00:00.123Z'), '2026-01-02 10:00:00.123'],
        ['dayAbove12', sql.DateTime, new Date('2026-01-13T10:00:00.000Z'), '2026-01-13 10:00:00.000'],
        ['smalldatetime', sql.SmallDateTime, new Date('2026-01-02T10:00:00.000Z'), '2026-01-02 10:00:00.000'],
        ['datetime2', sql.DateTime2(3), new Date('2026-01-02T10:00:00.123Z'), '2026-01-02 10:00:00.123'],
        ['date', sql.Date, new Date('2026-01-02T10:00:00.000Z'), '2026-01-02']
      ]
      const select = `select ${cases.map(([name]) => `convert(nvarchar(40), @${name}, 121) as ${name}`).join(', ')}`

      // SET DATEFORMAT lasts for the session, so the transaction keeps every request on one
      // connection, and the setting is put back before the connection goes back to the pool
      const tx = new sql.Transaction()
      const run = mode => {
        const req = new sql.Request(tx)
        for (const [name, type, value] of cases) req.input(name, type, value)
        return req[mode](select).then(result => result.recordset[0])
      }

      const test = async () => {
        await tx.begin()
        const session = await new sql.Request(tx).query('select date_format from sys.dm_exec_sessions where session_id = @@spid')
        const dateFormat = session.recordset[0].date_format
        assert.match(dateFormat, /^[dmy]{3}$/, 'the session should report its DATEFORMAT')
        try {
          await new sql.Request(tx).batch('set dateformat dmy')
          const [query, batch] = [await run('query'), await run('batch')]
          for (const [name, , , expected] of cases) {
            assert.strictEqual(batch[name], query[name], `@${name} should reach the server through batch() as it does through query()`)
            assert.strictEqual(batch[name], expected, `@${name} should reach the server as ${expected}`)
          }
        } finally {
          await new sql.Request(tx).batch(`set dateformat ${dateFormat}`)
          await tx.rollback()
        }
      }

      test().then(() => done(), done)
    }
  }
}
