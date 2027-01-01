'use strict'

/* globals describe, it, before, after, beforeEach, afterEach */

const sql = require('../../')
const assert = require('node:assert')
const { Readable, Writable } = require('node:stream')
const udt = require('../../lib/udt')
const { assertSafeProcedureName } = require('../../lib/utils')
const { cast, declare } = require('../../lib/datatypes')
const useTimeZone = require('./time-zone')
const BasePool = require('../../lib/base/connection-pool')
const ConnectionPool = require('../../lib/tedious/connection-pool')

require('./diagnostics')

// mocha takes any error that nothing handles, so this takes the next one from it, and
// handBackUnhandledErrors, which a suite that uses it runs after each test, hands it back
let mochaListeners = null
const nextUnhandledError = () => new Promise(resolve => {
  mochaListeners = {}
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    mochaListeners[event] = process.listeners(event)
    process.removeAllListeners(event)
    process.once(event, resolve)
  }
})
const handBackUnhandledErrors = () => {
  if (!mochaListeners) return
  for (const [event, listeners] of Object.entries(mochaListeners)) {
    process.removeAllListeners(event)
    for (const listener of listeners) process.on(event, listener)
  }
  mochaListeners = null
}

// waits for `promise`, and fails with `message` if it does not settle within `ms`, so a test
// whose wait never ends fails at once and does not wait for mocha's timeout
const within = (promise, message, ms = 1000) => {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(reject, ms, new Error(message))
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

describe('Unit', () => {
  it('table', done => {
    let t = new sql.Table('MyTable')
    t.columns.add('a', sql.Int, { nullable: false })
    t.columns.add('b', sql.VarChar(50), { nullable: true })
    assert.strictEqual(t.declare(), 'create table [MyTable] ([a] int not null, [b] varchar (50) null)')

    t.rows.add(777, 'asdf')
    t.rows.add(453)
    t.rows.add(4535434)
    t.rows.add(12, 'XCXCDCDSCDSC')
    t.rows.add(1)
    t.rows.add(7278, '4524254')

    assert.strictEqual(t.name, 'MyTable')
    assert.strictEqual(t.schema, null)
    assert.strictEqual(t.database, null)
    assert.strictEqual(t.path, '[MyTable]')
    assert.strictEqual(t.columns.length, 2)
    assert.strictEqual(t.rows.length, 6)
    assert.deepStrictEqual(t.rows[3], [12, 'XCXCDCDSCDSC'])
    assert.strictEqual(t.temporary, false)

    t.rows.clear()
    assert.strictEqual(t.rows.length, 0)

    t = new sql.Table('schm.MyTable')

    assert.strictEqual(t.name, 'MyTable')
    assert.strictEqual(t.schema, 'schm')
    assert.strictEqual(t.database, null)
    assert.strictEqual(t.path, '[schm].[MyTable]')
    assert.strictEqual(t.temporary, false)

    t = new sql.Table('db.schm.MyTable')

    assert.strictEqual(t.name, 'MyTable')
    assert.strictEqual(t.schema, 'schm')
    assert.strictEqual(t.database, 'db')
    assert.strictEqual(t.path, '[db].[schm].[MyTable]')
    assert.strictEqual(t.temporary, false)

    t = new sql.Table('[db.db].[schm.schm].[MyTable.MyTable]')

    assert.strictEqual(t.name, 'MyTable.MyTable')
    assert.strictEqual(t.schema, 'schm.schm')
    assert.strictEqual(t.database, 'db.db')
    assert.strictEqual(t.path, '[db.db].[schm.schm].[MyTable.MyTable]')
    assert.strictEqual(t.temporary, false)

    t = new sql.Table('#temporary')

    assert.strictEqual(t.name, '#temporary')
    assert.strictEqual(t.schema, null)
    assert.strictEqual(t.database, null)
    assert.strictEqual(t.path, '[#temporary]')
    assert.strictEqual(t.temporary, true)

    const rs = [
      { a: { b: { c: 1, d: 2 }, x: 3, y: 4 } }
    ]
    rs.columns = {
      'JSON_F52E2B61-18A1-11d1-B105-00805F49916B': {
        name: 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B',
        type: sql.NVarChar
      }
    }

    t = sql.Table.fromRecordset(rs, 'tablename')
    assert.strictEqual(t.declare(), 'create table [tablename] ([JSON_F52E2B61-18A1-11d1-B105-00805F49916B] nvarchar (MAX))')

    assert.strictEqual(t.columns.length, 1)
    assert.strictEqual(t.rows.length, 1)
    assert.deepStrictEqual(t.rows[0], ['{"a":{"b":{"c":1,"d":2},"x":3,"y":4}}'])

    t = new sql.Table('MyTable')
    t.columns.add('a', sql.Int, { primary: true })
    t.columns.add('b', sql.TinyInt, { nullable: true })
    assert.strictEqual(t.declare(), 'create table [MyTable] ([a] int primary key, [b] tinyint null)')

    t = new sql.Table('#mytemptable')
    t.columns.add('a', sql.Int, { primary: true })
    t.columns.add('b', sql.TinyInt, { nullable: true })
    t.columns.add('c', sql.TinyInt, { nullable: false, primary: true })
    assert.strictEqual(t.declare(), 'create table [#mytemptable] ([a] int, [b] tinyint null, [c] tinyint not null, constraint [PK_mytemptable] primary key ([a], [c]))')

    t = new sql.Table('MyTable')
    t.columns.add('name', sql.NVarChar, {
      length: Infinity
    })
    assert.strictEqual(t.columns[0].length, Infinity)
    return done()
  })

  it('bulk loads converted types as max', () => {
    const t = new sql.Table('MyTable')
    t.columns.add('x', sql.Xml, { nullable: true })
    t.columns.add('u', sql.UDT, { nullable: true })
    t.columns.add('g', sql.Geography, { nullable: true })
    t.columns.add('m', sql.Geometry, { nullable: true })
    t.columns.add('n', sql.UDT, { nullable: true, length: 50 })
    t._makeBulk()

    assert.strictEqual(t.columns[0].type, sql.NVarChar, 'an Xml column should be bulk loaded as an NVarChar')
    assert.strictEqual(t.columns[0].length, sql.MAX, 'an Xml column should be bulk loaded as max')
    for (const col of t.columns.slice(1, 4)) {
      assert.strictEqual(col.type, sql.VarBinary, `the ${col.name} column should be bulk loaded as a VarBinary`)
      assert.strictEqual(col.length, sql.MAX, `the ${col.name} column should be bulk loaded as max`)
    }
    assert.strictEqual(t.columns[4].length, 50, 'a length that was given should be kept')
    assert.strictEqual(t.declare(), 'create table [MyTable] ([x] nvarchar (MAX) null, [u] varbinary (MAX) null, [g] varbinary (MAX) null, [m] varbinary (MAX) null, [n] varbinary (50) null)', 'the created columns should be the same as before')
  })

  it('custom promise library', done => {
    let resolved = false

    class FakePromise {
      constructor (cb) {
        setImmediate(cb, () => {
          resolved = true
          this._then()
        }, err => {
          this.catch(err)
        })
      }

      then (func) {
        this._then = func
      }
    }

    sql.Promise = FakePromise
    sql.close().then(() => {
      assert.strictEqual(resolved, true)
      sql.Promise = Promise
      done()
    })
  })

  it('infer type by value', () => {
    assert.strictEqual(sql.Int, sql.getTypeByValue(23))
    assert.strictEqual(sql.Float, sql.getTypeByValue(1.23))
  })

  it('tagged template literals', () => {
    function query () {
      const values = Array.prototype.slice.call(arguments)
      const strings = values.shift()
      const input = []

      return {
        input,
        command: sql.Request.prototype._template.call({
          input () { input.push(Array.prototype.slice.call(arguments)) }
        }, strings, values)
      }
    }

    assert.deepStrictEqual(query`select * from myTable where id = ${123}`, {
      input: [['param1', 123]],
      command: 'select * from myTable where id = @param1'
    })
  })

  it('tagged template arrays', () => {
    function query () {
      const values = Array.prototype.slice.call(arguments)
      const strings = values.shift()
      const input = []
      return {
        input,
        command: sql.Request.prototype._template.call({
          input () { input.push(Array.prototype.slice.call(arguments)) }
        }, strings, values)
      }
    }

    assert.deepStrictEqual(query`select * from myTable where id in (${[1, 2, 3]})`, {
      input: [['param1_0', 1], ['param1_1', 2], ['param1_2', 3]],
      command: 'select * from myTable where id in (@param1_0, @param1_1, @param1_2)'
    })

    assert.deepStrictEqual(query`select * from myTable where id in (${[]})`, {
      input: [],
      command: 'select * from myTable where id in ()'
    })
  })

  it('tagged template literal request', () => {
    const req = new sql.Request()
    const sqlstr = req.template`select * from myTable where id = ${123}`
    assert.strictEqual(sqlstr, 'select * from myTable where id = @param1')
    assert.strictEqual(req.parameters.param1.value, 123)
  })
})

describe('Geometry Parsing', () => {
  it('polygon v1', () => {
    // select geometry::STGeomFromText(N'POLYGON((1 1, 3 1, 3 7, 1 1))',4326)
    const buffer = Buffer.from('E6100000010404000000000000000000F03F000000000000F03F0000000000000840000000000000F03F00000000000008400000000000001C40000000000000F03F000000000000F03F01000000020000000001000000FFFFFFFF0000000003', 'hex')
    const geom = udt.PARSERS.geometry(buffer)

    /*
{
  srid: 4326,
  version: 1,
  points: [
    Point { x: 1, y: 1, z: null, m: null },
    Point { x: 1, y: 3, z: null, m: null },
    Point { x: 7, y: 3, z: null, m: null },
    Point { x: 1, y: 1, z: null, m: null }
  ],
  figures: [ { attribute: 2, pointOffset: 0 } ],
  shapes: [ { parentOffset: -1, figureOffset: 0, type: 3 } ],
  segments: []
}
     */
    assert.strictEqual(geom.version, 1)
    assert.strictEqual(geom.srid, 4326)
    assert.strictEqual(geom.points.length, 4)
    assert.strictEqual(geom.points[0].x, 1)
    assert.strictEqual(geom.points[0].y, 1)
    assert.strictEqual(geom.points[1].x, 3)
    assert.strictEqual(geom.points[1].y, 1)
    assert.strictEqual(geom.points[2].x, 3)
    assert.strictEqual(geom.points[2].y, 7)
    assert.strictEqual(geom.points[3].x, 1)
    assert.strictEqual(geom.points[3].y, 1)
  })

  it('polygon v2', () => {
    // select geometry::STGeomFromText(N'POLYGON((1 1, 3 1, 3 1, 1 1))',4326)
    // (then tweak it to switch to v2: s/010/020/, though without any segments, it's kind of a moot point.)
    const buffer = Buffer.from('E6100000020004000000000000000000F03F000000000000F03F0000000000000840000000000000F03F0000000000000840000000000000F03F000000000000F03F000000000000F03F01000000020000000001000000FFFFFFFF0000000003', 'hex')
    const geom = udt.PARSERS.geometry(buffer)

    /*
{
  srid: 4326,
  version: 2,
  points: [
    Point { x: 1, y: 1, z: null, m: null },
    Point { x: 1, y: 3, z: null, m: null },
    Point { x: 1, y: 3, z: null, m: null },
    Point { x: 1, y: 1, z: null, m: null }
  ],
  figures: [ { attribute: 1, pointOffset: 0 } ],
  shapes: [ { parentOffset: -1, figureOffset: 0, type: 3 } ],
  segments: []
}
     */
    assert.strictEqual(geom.version, 2)
    assert.strictEqual(geom.srid, 4326)
    assert.strictEqual(geom.points.length, 4)
    assert.strictEqual(geom.points[0].x, 1)
    assert.strictEqual(geom.points[0].y, 1)
    assert.strictEqual(geom.points[1].x, 3)
    assert.strictEqual(geom.points[1].y, 1)
    assert.strictEqual(geom.points[2].x, 3)
    assert.strictEqual(geom.points[2].y, 1)
    assert.strictEqual(geom.points[3].x, 1)
    assert.strictEqual(geom.points[3].y, 1)
  })
})

describe('Geography Parsing', () => {
  it('polygon v1', () => {
    // select geography::STGeomFromText(N'POLYGON((1 1, 3 1, 3 7, 1 1))',4326)
    const buffer = Buffer.from('E6100000010404000000000000000000F03F000000000000F03F000000000000F03F00000000000008400000000000001C400000000000000840000000000000F03F000000000000F03F01000000020000000001000000FFFFFFFF0000000003', 'hex')
    const geo = udt.PARSERS.geography(buffer)

    /*
{
  srid: 4326,
  version: 1,
  points: [
    Point { x: 1, y: 1, z: null, m: null, lat: 1, lng: 1 },
    Point { x: 1, y: 3, z: null, m: null, lat: 1, lng: 3 },
    Point { x: 7, y: 3, z: null, m: null, lat: 7, lng: 3 },
    Point { x: 1, y: 1, z: null, m: null, lat: 1, lng: 1 }
  ],
  figures: [ { attribute: 2, pointOffset: 0 } ],
  shapes: [ { parentOffset: -1, figureOffset: 0, type: 3 } ],
  segments: []
}
    */
    assert.strictEqual(geo.version, 1)
    assert.strictEqual(geo.srid, 4326)
    assert.strictEqual(geo.points.length, 4)

    assert.strictEqual(geo.points[0].lng, 1)
    assert.strictEqual(geo.points[0].lat, 1)
    assert.strictEqual(geo.points[1].lng, 3)
    assert.strictEqual(geo.points[1].lat, 1)
    assert.strictEqual(geo.points[2].lng, 3)
    assert.strictEqual(geo.points[2].lat, 7)
    assert.strictEqual(geo.points[3].lng, 1)
    assert.strictEqual(geo.points[3].lat, 1)

    // Backwards compatibility: Preserve flipped x and y.
    assert.strictEqual(geo.points[0].y, 1)
    assert.strictEqual(geo.points[0].x, 1)
    assert.strictEqual(geo.points[1].y, 3)
    assert.strictEqual(geo.points[1].x, 1)
    assert.strictEqual(geo.points[2].y, 3)
    assert.strictEqual(geo.points[2].x, 7)
    assert.strictEqual(geo.points[3].y, 1)
    assert.strictEqual(geo.points[3].x, 1)
  })

  it('polygon v2', () => {
    // select geography::STGeomFromText(N'POLYGON((1 1, 3 1, 3 1, 1 1))',4326)
    const buffer = Buffer.from('E6100000020004000000000000000000F03F000000000000F03F000000000000F03F0000000000000840000000000000F03F0000000000000840000000000000F03F000000000000F03F01000000010000000001000000FFFFFFFF0000000003', 'hex')
    const geo = udt.PARSERS.geography(buffer)

    /*
{
  srid: 4326,
  version: 2,
  points: [
    Point { x: 1, y: 1, z: null, m: null, lat: 1, lng: 1 },
    Point { x: 1, y: 3, z: null, m: null, lat: 1, lng: 3 },
    Point { x: 1, y: 3, z: null, m: null, lat: 1, lng: 3 },
    Point { x: 1, y: 1, z: null, m: null, lat: 1, lng: 1 }
  ],
  figures: [ { attribute: 1, pointOffset: 0 } ],
  shapes: [ { parentOffset: -1, figureOffset: 0, type: 3 } ],
  segments: []
}
    */
    assert.strictEqual(geo.version, 2)
    assert.strictEqual(geo.srid, 4326)
    assert.strictEqual(geo.points.length, 4)

    assert.strictEqual(geo.points[0].lng, 1)
    assert.strictEqual(geo.points[0].lat, 1)
    assert.strictEqual(geo.points[1].lng, 3)
    assert.strictEqual(geo.points[1].lat, 1)
    assert.strictEqual(geo.points[2].lng, 3)
    assert.strictEqual(geo.points[2].lat, 1)
    assert.strictEqual(geo.points[3].lng, 1)
    assert.strictEqual(geo.points[3].lat, 1)

    // Backwards compatibility: Preserve flipped x and y.
    assert.strictEqual(geo.points[0].y, 1)
    assert.strictEqual(geo.points[0].x, 1)
    assert.strictEqual(geo.points[1].y, 3)
    assert.strictEqual(geo.points[1].x, 1)
    assert.strictEqual(geo.points[2].y, 3)
    assert.strictEqual(geo.points[2].x, 1)
    assert.strictEqual(geo.points[3].y, 1)
    assert.strictEqual(geo.points[3].x, 1)
  })
})

// Helper to build spatial binary buffers for testing
function buildSpatialBuffer (opts) {
  const parts = []
  const srid = Buffer.alloc(4)
  srid.writeInt32LE(opts.srid != null ? opts.srid : 4326, 0)
  parts.push(srid)
  parts.push(Buffer.from([opts.version || 1]))
  parts.push(Buffer.from([opts.flags || 0x04]))

  if (!(opts.flags & 0x08) && !(opts.flags & 0x10)) {
    const np = Buffer.alloc(4)
    np.writeUInt32LE(opts.points ? opts.points.length : 0, 0)
    parts.push(np)
  }

  if (opts.points) {
    for (const p of opts.points) {
      const pb = Buffer.alloc(16)
      pb.writeDoubleLE(p[0], 0)
      pb.writeDoubleLE(p[1], 8)
      parts.push(pb)
    }
  }

  if (opts.zValues) {
    for (const z of opts.zValues) {
      const zb = Buffer.alloc(8)
      zb.writeDoubleLE(z, 0)
      parts.push(zb)
    }
  }

  if (opts.mValues) {
    for (const m of opts.mValues) {
      const mb = Buffer.alloc(8)
      mb.writeDoubleLE(m, 0)
      parts.push(mb)
    }
  }

  if (!(opts.flags & 0x08) && !(opts.flags & 0x10)) {
    if (opts.figures) {
      const nf = Buffer.alloc(4)
      nf.writeUInt32LE(opts.figures.length, 0)
      parts.push(nf)
      for (const f of opts.figures) {
        const fb = Buffer.alloc(5)
        fb.writeUInt8(f[0], 0)
        fb.writeInt32LE(f[1], 1)
        parts.push(fb)
      }
    }
    if (opts.shapes) {
      const ns = Buffer.alloc(4)
      ns.writeUInt32LE(opts.shapes.length, 0)
      parts.push(ns)
      for (const s of opts.shapes) {
        const sb = Buffer.alloc(9)
        sb.writeInt32LE(s[0], 0)
        sb.writeInt32LE(s[1], 4)
        sb.writeUInt8(s[2], 8)
        parts.push(sb)
      }
    }
  }

  if (opts.segments) {
    const nseg = Buffer.alloc(4)
    nseg.writeUInt32LE(opts.segments.length, 0)
    parts.push(nseg)
    for (const seg of opts.segments) {
      parts.push(Buffer.from([seg]))
    }
  }

  if (opts.extraBytes) {
    parts.push(opts.extraBytes)
  }

  const buf = Buffer.concat(parts)
  buf.position = 0
  return buf
}

describe('Geography/Geometry - single point (P flag)', () => {
  it('parses single geography point', () => {
    // P flag = bit 3 = 0x08, V = bit 2 = 0x04 => 0x0C
    const buf = buildSpatialBuffer({
      flags: 0x0C,
      points: [[45.0, -93.0]]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.points.length, 1)
    assert.strictEqual(geo.points[0].lat, 45.0)
    assert.strictEqual(geo.points[0].lng, -93.0)
    assert.strictEqual(geo.figures.length, 1)
    assert.strictEqual(geo.shapes.length, 1)
    assert.strictEqual(geo.shapes[0].type, 0x01)
  })

  it('parses single geometry point', () => {
    const buf = buildSpatialBuffer({
      flags: 0x0C,
      points: [[10.0, 20.0]]
    })
    const geom = udt.PARSERS.geometry(buf)
    assert.strictEqual(geom.points.length, 1)
    assert.strictEqual(geom.points[0].x, 10.0)
    assert.strictEqual(geom.points[0].y, 20.0)
  })
})

describe('Geography/Geometry - single line (L flag)', () => {
  it('parses single line geography', () => {
    // L flag = bit 4 = 0x10, V = bit 2 = 0x04 => 0x14
    const buf = buildSpatialBuffer({
      flags: 0x14,
      points: [[0.0, 0.0], [1.0, 1.0]]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.points.length, 2)
    assert.strictEqual(geo.figures.length, 1)
    assert.strictEqual(geo.shapes.length, 1)
    assert.strictEqual(geo.shapes[0].type, 0x02)
  })
})

describe('Geography/Geometry - Z and M values', () => {
  it('parses geography with Z values', () => {
    // Z = bit 0 = 0x01, V = bit 2 = 0x04 => 0x05
    const buf = buildSpatialBuffer({
      flags: 0x05,
      points: [[1.0, 2.0], [3.0, 4.0], [5.0, 6.0]],
      zValues: [100.0, 200.0, 300.0],
      figures: [[0x02, 0]],
      shapes: [[-1, 0, 0x02]]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.points.length, 3)
    assert.strictEqual(geo.points[0].z, 100.0)
    assert.strictEqual(geo.points[1].z, 200.0)
    assert.strictEqual(geo.points[2].z, 300.0)
  })

  it('parses geography with Z and M values', () => {
    // Z = 0x01, M = 0x02, V = 0x04 => 0x07
    const buf = buildSpatialBuffer({
      flags: 0x07,
      points: [[1.0, 2.0], [3.0, 4.0]],
      zValues: [10.0, 20.0],
      mValues: [0.5, 0.75],
      figures: [[0x01, 0]],
      shapes: [[-1, 0, 0x02]]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.points[0].z, 10.0)
    assert.strictEqual(geo.points[1].z, 20.0)
    assert.strictEqual(geo.points[0].m, 0.5)
    assert.strictEqual(geo.points[1].m, 0.75)
  })
})

describe('Geography/Geometry - v2 with segments', () => {
  it('parses v2 geography with circular arc segments', () => {
    const buf = buildSpatialBuffer({
      version: 2,
      flags: 0x04,
      points: [[0.0, 1.0], [1.0, 0.0], [0.0, -1.0]],
      figures: [[0x02, 0]],
      shapes: [[-1, 0, 0x08]],
      segments: [0x01]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.version, 2)
    assert.strictEqual(geo.points.length, 3)
    assert.strictEqual(geo.shapes[0].type, 0x08)
    assert.strictEqual(geo.segments.length, 1)
    assert.strictEqual(geo.segments[0].type, 0x01)
  })

  it('parses v2 with multiple segment types', () => {
    const buf = buildSpatialBuffer({
      version: 2,
      flags: 0x04,
      points: [[0, 0], [1, 0], [2, 0], [3, 1], [4, 0]],
      figures: [[0x03, 0]],
      shapes: [[-1, 0, 0x09]],
      segments: [0x03, 0x02]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.segments.length, 2)
    assert.strictEqual(geo.segments[0].type, 0x03)
    assert.strictEqual(geo.segments[1].type, 0x02)
  })
})

describe('Geography/Geometry - v2 H flag (IsLargerThanAHemisphere)', () => {
  it('correctly parses H flag on bit 5', () => {
    // V=0x04, H=0x20 => 0x24
    const buf = buildSpatialBuffer({
      version: 2,
      flags: 0x24,
      points: [[0.0, 1.0], [1.0, 0.0], [0.0, -1.0]],
      figures: [[0x02, 0]],
      shapes: [[-1, 0, 0x08]],
      segments: [0x01]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.version, 2)
    assert.strictEqual(geo.points.length, 3)
    // P flag (bit 3) should NOT be set
    assert.strictEqual(geo.figures.length, 1)
    assert.notStrictEqual(geo.figures[0].attribute, undefined)
  })
})

describe('Geography/Geometry - multi-shape geometries', () => {
  it('parses multipolygon with nested shapes', () => {
    const buf = buildSpatialBuffer({
      flags: 0x04,
      points: [[0, 0], [0, 10], [10, 10], [0, 0], [20, 20], [20, 30], [30, 30], [20, 20]],
      figures: [[0x02, 0], [0x02, 4]],
      shapes: [[-1, -1, 0x06], [0, 0, 0x03], [0, 1, 0x03]]
    })
    const geo = udt.PARSERS.geography(buf)
    assert.strictEqual(geo.points.length, 8)
    assert.strictEqual(geo.figures.length, 2)
    assert.strictEqual(geo.shapes.length, 3)
    assert.strictEqual(geo.shapes[0].type, 0x06)
    assert.strictEqual(geo.shapes[1].type, 0x03)
    assert.strictEqual(geo.shapes[2].type, 0x03)
  })

  it('parses geometry collection', () => {
    const buf = buildSpatialBuffer({
      flags: 0x04,
      points: [[1, 1], [0, 0], [1, 1], [2, 0]],
      figures: [[0x01, 0], [0x01, 1]],
      shapes: [[-1, -1, 0x07], [0, 0, 0x01], [0, 1, 0x02]]
    })
    const geom = udt.PARSERS.geometry(buf)
    assert.strictEqual(geom.shapes.length, 3)
    assert.strictEqual(geom.shapes[0].type, 0x07)
    assert.strictEqual(geom.shapes[1].type, 0x01)
    assert.strictEqual(geom.shapes[2].type, 0x02)
  })
})

describe('Geography/Geometry - null and empty', () => {
  it('returns null for null geometry (srid = -1)', () => {
    const buf = Buffer.alloc(6)
    buf.writeInt32LE(-1, 0)
    buf.writeUInt8(1, 4)
    buf.writeUInt8(0x04, 5)
    buf.position = 0
    const result = udt.PARSERS.geography(buf)
    assert.strictEqual(result, null)
  })

  it('parses empty geometry (zero points, figures, shapes)', () => {
    const buf = buildSpatialBuffer({
      flags: 0x04,
      points: [],
      figures: [],
      shapes: []
    })
    const geom = udt.PARSERS.geometry(buf)
    assert.strictEqual(geom.points.length, 0)
    assert.strictEqual(geom.figures.length, 0)
    assert.strictEqual(geom.shapes.length, 0)
  })
})

describe('Geography/Geometry - truncated data handling', () => {
  it('throws on buffer too short for header', () => {
    const buf = Buffer.alloc(3)
    buf.position = 0
    assert.throws(() => udt.PARSERS.geography(buf), /truncated/)
  })

  it('throws on truncated point data', () => {
    // Valid header claiming 100 points, but buffer only has room for 1
    const buf = buildSpatialBuffer({
      flags: 0x04,
      points: [[1.0, 2.0]]
    })
    // Corrupt the numberOfPoints field to claim 100 points
    buf.writeUInt32LE(100, 6)
    buf.position = 0
    assert.throws(() => udt.PARSERS.geography(buf), /truncated/)
  })

  it('throws on truncated figure data', () => {
    const buf = buildSpatialBuffer({
      flags: 0x04,
      points: [[1, 1], [2, 2], [3, 3]],
      figures: [[0x02, 0]],
      shapes: [[-1, 0, 0x03]]
    })
    // Corrupt numberOfFigures to claim 100 figures
    const figCountOffset = 6 + 4 + 3 * 16
    buf.writeUInt32LE(100, figCountOffset)
    buf.position = 0
    assert.throws(() => udt.PARSERS.geography(buf), /truncated/)
  })

  it('throws on truncated Z data', () => {
    // Z flag set but no room for Z values
    const buf = buildSpatialBuffer({
      flags: 0x05,
      points: [[1, 1], [2, 2]],
      // deliberately omit zValues
      figures: [[0x01, 0]],
      shapes: [[-1, 0, 0x02]]
    })
    buf.position = 0
    assert.throws(() => udt.PARSERS.geography(buf), /truncated/)
  })
})

describe('value handlers', () => {
  afterEach('reset valueHandler', () => {
    sql.valueHandler.clear()
  })
  it('can set a value handler', () => {
    assert.strictEqual(sql.valueHandler instanceof Map, true)
    assert.strictEqual(sql.valueHandler.size, 0)
    sql.valueHandler.set(sql.TYPES.Int, (value) => value.toUpperCase())
    assert.strictEqual(sql.valueHandler.size, 1)
    assert.strictEqual(sql.valueHandler.has(sql.TYPES.Int), true)
  })
  it('can delete a value handler', () => {
    assert.strictEqual(sql.valueHandler instanceof Map, true)
    assert.strictEqual(sql.valueHandler.size, 0)
    sql.valueHandler.set(sql.TYPES.Int, (value) => value.toUpperCase())
    assert.strictEqual(sql.valueHandler.size, 1)
    assert.strictEqual(sql.valueHandler.has(sql.TYPES.Int), true)
    sql.valueHandler.delete(sql.TYPES.Int)
    assert.strictEqual(sql.valueHandler.has(sql.TYPES.Int), false)
    assert.strictEqual(sql.valueHandler.size, 0)
  })
  it('can reset all value handlers', () => {
    assert.strictEqual(sql.valueHandler instanceof Map, true)
    assert.strictEqual(sql.valueHandler.size, 0)
    sql.valueHandler.set(sql.TYPES.Int, (value) => value.toUpperCase())
    sql.valueHandler.set(sql.TYPES.BigInt, (value) => value.toUpperCase())
    assert.strictEqual(sql.valueHandler.size, 2)
    assert.strictEqual(sql.valueHandler.has(sql.TYPES.Int), true)
    assert.strictEqual(sql.valueHandler.has(sql.TYPES.BigInt), true)
    sql.valueHandler.clear()
    assert.strictEqual(sql.valueHandler.size, 0)
  })
})

// what a value handler can throw that cannot be read: a revoked Proxy, whose prototype cannot be
// looked up, and an Error whose message throws as it is read
const UNREADABLE_THROWS = [
  ['a revoked Proxy', () => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    return proxy
  }],
  ['an Error whose message cannot be read', () => Object.defineProperty(new Error(), 'message', {
    get () { throw new Error('the message cannot be read') }
  })]
]

describe('batch output parameters (tedious)', () => {
  const { EventEmitter } = require('node:events')
  const tds = require('tedious')
  const Request = require('../../lib/tedious/request')

  const batchRequest = () => {
    const connection = new EventEmitter()
    // tedious keeps the resolved connection options here, and batch() reads useUTC from them
    connection.config = { options: { useUTC: true } }
    connection.execSqlBatch = req => {
      const send = (names, values, more) => {
        const columns = names.map(colName => ({ colName, type: tds.TYPES.Int, dataLength: 4, flags: 0 }))
        req.emit('columnMetadata', columns)
        req.emit('row', columns.map((metadata, i) => ({ metadata, value: values[i] })))
        req.emit('done', 1, more)
      }
      send(['n', 'n'], [2, 3], true)
      send(['___return___', 'n'], [2, 3], true)
      send(['___return___', 'other', 'total'], [1, 8, 9], true)
      send(['___return___', 'total', 'other'], [1, 5, null], false)
      req.callback(undefined, 0)
    }
    const pool = new BasePool({})
    pool._connected = true
    pool._acquire = () => Promise.resolve(connection)
    pool.release = () => pool
    const request = new Request(pool)
    request.arrayRowMode = true
    return request.output('total', sql.Int).output('other', sql.Int)
  }

  const command = 'select 2 as n, 3 as n; select 2 as [___return___], 3 as n; select 1 as [___return___], 8 as other, 9 as total; set @total = 5'

  it('keeps output parameters keyed by name in array row mode', async () => {
    const result = await batchRequest().batch(command)
    assert.deepStrictEqual(result.recordsets, [[[2, 3]], [[2, 3]], [[1, 8, 9]]])
    assert.deepStrictEqual(result.output, { total: 5, other: null })
  })

  it('does not stream the output parameter recordset in array row mode', async () => {
    const request = batchRequest()
    request.stream = true
    const rows = []
    const recordsets = []
    request.on('recordset', columns => recordsets.push(columns.map(column => column.name)))
    request.on('row', row => rows.push(row))
    const result = await request.batch(command)
    assert.deepStrictEqual(rows, [[2, 3], [2, 3], [1, 8, 9]])
    assert.deepStrictEqual(recordsets, [['n', 'n'], ['___return___', 'n'], ['___return___', 'other', 'total']])
    assert.deepStrictEqual(result.output, { total: 5, other: null })
  })
})

describe('batch results and output parameters (tedious)', () => {
  const { EventEmitter } = require('node:events')
  const tds = require('tedious')
  const Request = require('../../lib/tedious/request')
  // each result is its column names and the values of its one row
  const OUTPUT = [['___return___', 'total', 'other'], [1, 5, null]]

  // the SQL text of each batch that the last request made sent
  let sent

  // a batch request with the output parameters `total` and `other`, whose batch gives `results`
  const batchRequest = (...results) => {
    sent = []
    const connection = new EventEmitter()
    // tedious keeps the resolved connection options here, and batch() reads useUTC from them
    connection.config = { options: { useUTC: true } }
    connection.execSqlBatch = req => {
      sent.push(req.sqlTextOrProcedure)
      results.forEach(([names, values], index) => {
        const columns = names.map(colName => ({ colName, type: tds.TYPES.Int, dataLength: 4, flags: 0 }))
        req.emit('columnMetadata', columns)
        req.emit('row', columns.map((metadata, i) => ({ metadata, value: values[i] })))
        req.emit('done', 1, index < results.length - 1)
      })
      req.callback(undefined, 0)
    }
    const pool = new BasePool({})
    pool._connected = true
    pool._acquire = () => Promise.resolve(connection)
    pool.release = () => pool
    return new Request(pool).output('total', sql.Int).output('other', sql.Int)
  }

  for (const arrayRowMode of [false, true]) {
    it(`should keep the last result of a batch that ends before the output parameters are selected${arrayRowMode ? ', in array row mode' : ''}`, async () => {
      const request = batchRequest([['a'], [7]])
      request.arrayRowMode = arrayRowMode
      const result = await request.batch('select 7 as a; set @total = 5; return')
      assert.deepStrictEqual(result.recordsets, [[arrayRowMode ? [7] : { a: 7 }]], 'the last result of the batch should be kept')
      assert.deepStrictEqual(result.output, {}, 'no output parameters should be reported, as they were not selected')
    })

    it(`should stream a result of the batch that has a ___return___ column${arrayRowMode ? ', in array row mode' : ''}`, async () => {
      const request = batchRequest([['___return___', 'n'], [2, 3]], OUTPUT)
      request.arrayRowMode = arrayRowMode
      request.stream = true
      const recordsets = []
      const rows = []
      request.on('recordset', columns => recordsets.push(Object.values(columns).map(column => column.name)))
      request.on('row', row => rows.push(row))
      const result = await request.batch('select 2 as [___return___], 3 as n; set @total = 5')
      assert.deepStrictEqual(recordsets, [['___return___', 'n']], 'the result of the batch should be streamed')
      assert.deepStrictEqual(rows, [arrayRowMode ? [2, 3] : { ___return___: 2, n: 3 }], 'the row of the batch should be streamed')
      assert.deepStrictEqual(result.output, { total: 5, other: null }, 'the output parameters should be reported')
    })
  }

  it('should keep a result of the batch with the same columns as the output parameters when it is not the last', async () => {
    const request = batchRequest([['___return___', 'total', 'other'], [1, 8, 9]], OUTPUT)
    const result = await request.batch('select 1 as [___return___], 8 as total, 9 as other; set @total = 5')
    assert.deepStrictEqual(result.recordsets, [[{ ___return___: 1, total: 8, other: 9 }]], 'the result of the batch should be kept')
    assert.deepStrictEqual(result.output, { total: 5, other: null }, 'the output parameters should come from the last result')
  })

  it('should select the output parameters on a new line, so that a comment at the end of the batch does not hide them', async () => {
    const request = batchRequest([['a'], [4]], OUTPUT)
    request.input('in', sql.Int, 4)
    const result = await request.batch('select @in as a; set @total = @in + 1 -- note')
    assert.deepStrictEqual(sent, [
      'declare @total int, @other int, @in int;select @total = null, @other = null, @in = 4;' +
      'select @in as a; set @total = @in + 1 -- note\n;select 1 as [___return___], @total as [total], @other as [other]'
    ], 'the batch should follow the declarations, and a new line should end it before the SELECT of the output parameters')
    assert.deepStrictEqual(result.recordsets, [[{ a: 4 }]], 'the result of the batch should be kept')
    assert.deepStrictEqual(result.output, { total: 5, other: null }, 'the output parameters should be reported')
  })
})

describe('a value handler that throws (tedious)', () => {
  const { EventEmitter } = require('node:events')
  const tds = require('tedious')
  const Request = require('../../lib/tedious/request')
  const RequestError = require('../../lib/error/request-error')

  const INT = { colName: 'n', type: tds.TYPES.Int, dataLength: 4, flags: 0 }
  const JSON_COLUMN = { colName: 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B', type: tds.TYPES.NVarChar, dataLength: 4000, flags: 0 }

  before(() => { sql.Promise = Promise })
  afterEach(() => sql.valueHandler.clear())

  // a handler for int columns that throws for the value 2, and notes each value it is given. It
  // throws what it is given, which can be undefined, or else an Error
  const failOnTwo = (...args) => {
    const thrown = args.length ? args[0] : new Error('thrown by the handler')
    const given = []
    sql.valueHandler.set(sql.TYPES.Int, value => {
      given.push(value)
      if (value === 2) throw thrown
      return value * 10
    })
    return { given, thrown }
  }

  // stands in for a tedious connection that answers each request with `play`, which emits on the
  // request what tedious would. What the request's listeners throw is noted rather than let out,
  // where tedious 19 would crash the process with it and tedious 20 would close the connection
  const connect = play => {
    const connection = Object.assign(new EventEmitter(), {
      escaped: [],
      cancel () {}
    })
    connection.execSql = connection.execSqlBatch = connection.callProcedure = request => {
      const emit = (...args) => {
        try {
          request.emit(...args)
        } catch (e) {
          connection.escaped.push(e)
        }
      }
      setImmediate(play, { request, connection, emit })
    }
    return connection
  }

  // a result set of an int column with a row for each value
  const ints = (...values) => ({ emit }) => {
    emit('columnMetadata', [INT])
    for (const value of values) emit('row', [{ value, metadata: INT }])
    emit('doneInProc', values.length, true)
  }

  // the request completes once each of `plays` has played
  const complete = (...plays) => context => {
    for (const play of plays) play(context)
    context.request.callback(undefined, 0)
  }

  // a pool that lends `connection`, and counts the times it gets it back
  const lend = connection => {
    const pool = new BasePool({})
    pool._connected = true
    pool.released = 0
    pool._acquire = () => Promise.resolve(connection)
    pool.release = () => {
      pool.released++
      return pool
    }
    return pool
  }

  // the connection should go back to the pool once, with nothing thrown into tedious and none of
  // the request's listeners left on it
  const assertReleased = (pool, connection) => {
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
    assert.deepStrictEqual(connection.escaped, [], 'nothing should be thrown into tedious')
    for (const event of ['infoMessage', 'errorMessage', 'error']) {
      assert.strictEqual(connection.listenerCount(event), 0, `the request should take its '${event}' listener off the connection`)
    }
  }

  const isHandlerError = thrown => err => {
    assert.ok(err instanceof RequestError, `the error should be a RequestError, got ${err.name}`)
    assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
    assert.strictEqual(err.originalError, thrown, 'the error should keep what the handler threw')
    assert.strictEqual(err.message, thrown.message, 'the error should have the message of what the handler threw')
    return true
  }

  it('should reject a query, give the connection back, and call no handler after it', async () => {
    const { given, thrown } = failOnTwo()
    const connection = connect(complete(ints(1, 2, 3), ints(4)))
    const pool = lend(connection)

    await assert.rejects(new Request(pool).query('select n from t'), isHandlerError(thrown))
    assert.deepStrictEqual(given, [1, 2], 'no handler should be called once one has thrown')
    assertReleased(pool, connection)
  })

  it('should reject a query in array row mode', async () => {
    const { thrown } = failOnTwo()
    const connection = connect(complete(ints(1, 2)))
    const pool = lend(connection)
    const request = new Request(pool)
    request.arrayRowMode = true

    await assert.rejects(request.query('select n from t'), isHandlerError(thrown))
    assertReleased(pool, connection)
  })

  it('should call back with the error', async () => {
    const { thrown } = failOnTwo()
    const connection = connect(complete(ints(1, 2)))
    const pool = lend(connection)

    const [err, result] = await new Promise(resolve => new Request(pool).query('select n from t', (...args) => resolve(args)))
    isHandlerError(thrown)(err)
    assert.strictEqual(result, undefined, 'there should be no result')
    assertReleased(pool, connection)
  })

  it('should reject an execute', async () => {
    const { thrown } = failOnTwo()
    const connection = connect(complete(ints(1, 2)))
    const pool = lend(connection)

    await assert.rejects(new Request(pool).execute('p'), isHandlerError(thrown))
    assertReleased(pool, connection)
  })

  it('should reject a batch', async () => {
    const { thrown } = failOnTwo()
    const connection = connect(complete(ints(1, 2)))
    const pool = lend(connection)

    await assert.rejects(new Request(pool).batch('select n from t'), isHandlerError(thrown))
    assertReleased(pool, connection)
  })

  for (const method of ['query', 'execute']) {
    it(`should emit the error from a stream, then no more rows, then done (${method})`, async () => {
      const { thrown } = failOnTwo()
      const json = ({ emit }) => {
        emit('columnMetadata', [JSON_COLUMN])
        emit('row', [{ value: '[{"a":1}]', metadata: JSON_COLUMN }])
        emit('doneInProc', 1, true)
      }
      const connection = connect(complete(ints(1, 2, 3), ints(4), json))
      const pool = lend(connection)
      const request = new Request(pool)
      request.stream = true
      const events = []
      request.on('row', row => events.push(row))
      request.on('error', err => events.push(err))
      await new Promise(resolve => {
        request.on('done', resolve)
        request[method](method === 'execute' ? 'p' : 'select n from t')
      })

      assert.strictEqual(events.length, 2, 'the stream should emit the row before the failure and the error, and nothing else')
      assert.deepStrictEqual(events[0], { n: 10 }, 'the row before the failure should be emitted')
      isHandlerError(thrown)(events[1])
      assertReleased(pool, connection)
    })
  }

  it('should end a readable stream with the error', async () => {
    const { thrown } = failOnTwo()
    const connection = connect(complete(ints(1, 2, 3)))
    const pool = lend(connection)
    const request = new Request(pool)
    const readable = request.toReadableStream()
    const rows = []
    readable.on('data', row => rows.push(row))
    const failed = new Promise(resolve => readable.on('error', resolve))
    const done = new Promise(resolve => request.on('done', resolve))
    request.query('select n from t')

    isHandlerError(thrown)(await within(failed, 'the readable stream should fail'))
    await within(done, 'the request should run to its end')
    assert.deepStrictEqual(rows, [{ n: 10 }], 'the readable stream should have only the row before the failure')
    assertReleased(pool, connection)
  })

  for (const [what, value, message] of [
    ['a string', 'not an error', 'not an error'],
    ['a symbol', Symbol('not an error'), 'Symbol(not an error)'],
    ['undefined', undefined, 'undefined']
  ]) {
    it(`should reject with an Error made from ${what} that is thrown`, async () => {
      failOnTwo(value)
      const connection = connect(complete(ints(1, 2)))
      const pool = lend(connection)

      await assert.rejects(new Request(pool).query('select n from t'), err => {
        assert.ok(err instanceof RequestError, `the error should be a RequestError, got ${err.name}`)
        assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
        assert.ok(err.originalError instanceof Error, 'the error should keep an Error made from what was thrown')
        assert.strictEqual(err.message, message, 'the error should have what was thrown as its message')
        return true
      })
      assertReleased(pool, connection)
    })
  }

  it('should reject with the code of a request error, whatever the code of what was thrown', async () => {
    const { thrown } = failOnTwo(Object.assign(new TypeError('thrown with a code'), { code: 'ERR_INVALID_ARG_TYPE' }))
    const connection = connect(complete(ints(1, 2)))
    const pool = lend(connection)

    await assert.rejects(new Request(pool).query('select n from t'), isHandlerError(thrown))
  })

  for (const [what, make] of UNREADABLE_THROWS) {
    it(`should reject with an Error that has ${what} that is thrown as its cause`, async () => {
      const { thrown } = failOnTwo(make())
      const connection = connect(complete(ints(1, 2)))
      const pool = lend(connection)

      await assert.rejects(new Request(pool).query('select n from t'), err => {
        assert.ok(err instanceof RequestError, `the error should be a RequestError, got ${err.name}`)
        assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
        assert.strictEqual(err.originalError.cause, thrown, 'the error should keep what was thrown as the cause of its original error')
        assert.strictEqual(err.message, 'A value handler threw a value that cannot be read.', 'the error should say that what was thrown cannot be read')
        return true
      })
      assertReleased(pool, connection)
    })
  }

  for (const method of ['query', 'execute']) {
    it(`should keep no part of a JSON result after the failure (${method})`, async () => {
      const { thrown } = failOnTwo()
      // a result in the column of FOR JSON output that is not JSON
      const brokenJson = ({ emit }) => {
        emit('columnMetadata', [JSON_COLUMN])
        emit('row', [{ value: '[{"a":', metadata: JSON_COLUMN }])
        emit('doneInProc', 1, true)
      }
      const connection = connect(complete(ints(1, 2), brokenJson))
      const pool = lend(connection)
      pool.config.parseJSON = true

      await assert.rejects(new Request(pool)[method](method === 'execute' ? 'p' : 'select n from t'), err => {
        isHandlerError(thrown)(err)
        assert.deepStrictEqual(err.precedingErrors, [], 'the JSON result after the failure should not be parsed')
        return true
      })
      assertReleased(pool, connection)
    })
  }

  // tedious reports the errors of a request to its callback as well, which are matched up with
  // the ones the connection emitted on the way
  it('should keep the errors from the server in the order they came, around the error', async () => {
    const { thrown } = failOnTwo()
    const serverError = message => ({ message, number: 50000, state: 1, class: 16 })
    const connection = connect(context => {
      context.connection.emit('errorMessage', serverError('before'))
      ints(1, 2)(context)
      context.connection.emit('errorMessage', serverError('after'))
      context.request.callback(new AggregateError([new Error('before'), new Error('after')]), 0)
    })
    const pool = lend(connection)

    await assert.rejects(new Request(pool).query('select n from t'), err => {
      assert.strictEqual(err.message, 'after', 'the error should be the last one')
      assert.deepStrictEqual(err.precedingErrors.map(e => e.message), ['before', thrown.message], 'the errors before it should precede it, each once and in order')
      return true
    })
    assertReleased(pool, connection)
  })
})

describe('connection string parser', () => {
  it('parses named instance and port', () => {
    const config = BasePool.parseConnectionString('Data source=instance\\database,1234')
    assert.deepStrictEqual(config, {
      options: {
        instanceName: 'database'
      },
      pool: {},
      port: 1234,
      server: 'instance'
    })
  })
  it('parses named instance and port (with instance port)', () => {
    const config = BasePool.parseConnectionString('Data source=instance,1234\\database')
    assert.deepStrictEqual(config, {
      options: {
        instanceName: 'database'
      },
      pool: {},
      port: 1234,
      server: 'instance'
    })
  })
  it('parses named instance', () => {
    const config = BasePool.parseConnectionString('Data source=instance\\database')
    assert.deepStrictEqual(config, {
      options: {
        instanceName: 'database'
      },
      pool: {},
      port: 1433,
      server: 'instance'
    })
  })
})

describe('connection string boolean options', () => {
  it('parses useUTC=False as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;useUTC=False')
    assert.strictEqual(config.options.useUTC, false)
  })

  it('parses useUTC=True as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;useUTC=True')
    assert.strictEqual(config.options.useUTC, true)
  })

  it('parses useUTC=false as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;useUTC=false')
    assert.strictEqual(config.options.useUTC, false)
  })

  it('parses stream=False as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;stream=False')
    assert.strictEqual(config.stream, false)
  })

  it('parses stream=True as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;stream=True')
    assert.strictEqual(config.stream, true)
  })

  it('parses parseJSON=False as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;parseJSON=False')
    assert.strictEqual(config.parseJSON, false)
  })

  it('parses parseJSON=True as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;parseJSON=True')
    assert.strictEqual(config.parseJSON, true)
  })
})

describe('connection string encrypt option', () => {
  it('does not set encrypt when Encrypt is left out', () => {
    const config = BasePool._parseConnectionString('Server=localhost')
    assert.strictEqual('encrypt' in config.options, false)
  })

  it('does not set encrypt when Encrypt is empty', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=')
    assert.strictEqual('encrypt' in config.options, false)
  })

  it('does not set encrypt when Encrypt is empty and parses the next pair', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=;Database=db')
    assert.strictEqual('encrypt' in config.options, false)
    assert.strictEqual(config.database, 'db')
  })

  it('does not set encrypt when Encrypt is only whitespace', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt={ }')
    assert.strictEqual('encrypt' in config.options, false)
  })

  it('parses Encrypt=true as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=true')
    assert.strictEqual(config.options.encrypt, true)
  })

  it('parses Encrypt=yes as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=yes')
    assert.strictEqual(config.options.encrypt, true)
  })

  it('parses Encrypt=false as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=false')
    assert.strictEqual(config.options.encrypt, false)
  })

  it('parses Encrypt=no as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=no')
    assert.strictEqual(config.options.encrypt, false)
  })

  it('parses Encrypt=1 as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=1')
    assert.strictEqual(config.options.encrypt, true)
  })

  it('parses Encrypt=0 as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=0')
    assert.strictEqual(config.options.encrypt, false)
  })

  it('parses Encrypt=FALSE as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=FALSE')
    assert.strictEqual(config.options.encrypt, false)
  })

  it('parses Encrypt=mandatory as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=mandatory')
    assert.strictEqual(config.options.encrypt, true)
  })

  it('parses Encrypt=optional as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=optional')
    assert.strictEqual(config.options.encrypt, false)
  })

  it('parses Encrypt=Optional as false', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=Optional')
    assert.strictEqual(config.options.encrypt, false)
  })

  it('parses Encrypt=strict as strict', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=strict')
    assert.strictEqual(config.options.encrypt, 'strict')
  })

  it('parses Encrypt=Strict as strict', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=Strict')
    assert.strictEqual(config.options.encrypt, 'strict')
  })

  it('parses Encrypt=STRICT as strict', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt=STRICT')
    assert.strictEqual(config.options.encrypt, 'strict')
  })

  it('parses a quoted Encrypt strict value as strict', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Encrypt={strict}')
    assert.strictEqual(config.options.encrypt, 'strict')
  })

  it('uses the tedious default when Encrypt is empty', () => {
    const config = new ConnectionPool('Server=localhost;Encrypt=;Database=db')._config()
    assert.strictEqual(config.options.encrypt, true)
    assert.strictEqual(config.options.database, 'db')
  })

  it('uses Encrypt=false in the tedious config', () => {
    const config = new ConnectionPool('Server=localhost;Encrypt=false')._config()
    assert.strictEqual(config.options.encrypt, false)
  })

  it('uses Encrypt=Strict in the tedious config', () => {
    const config = new ConnectionPool('Server=localhost;Encrypt=Strict')._config()
    assert.strictEqual(config.options.encrypt, 'strict')
  })

  describe('msnodesqlv8', () => {
    const Module = require('node:module')
    // msnodesqlv8 is a native module that only the Windows CI jobs install, so a stand-in
    // keeps the connection string that the pool opens, and refuses the connection
    const STUB = 'msnodesqlv8-stub'
    const POOL = require.resolve('../../lib/msnodesqlv8/connection-pool')
    let resolveFilename
    let MsnodesqlPool
    let connectionString

    before(() => {
      resolveFilename = Module._resolveFilename
      Module._resolveFilename = function (request, ...rest) {
        return request === 'msnodesqlv8' ? STUB : resolveFilename.call(this, request, ...rest)
      }
      const exports = {
        open (cfg, callback) {
          connectionString = cfg.conn_str
          setImmediate(callback, new Error('no server'))
        }
      }
      require.cache[STUB] = { id: STUB, filename: STUB, loaded: true, exports }
      MsnodesqlPool = require(POOL)
    })

    after(() => {
      Module._resolveFilename = resolveFilename
      delete require.cache[STUB]
      delete require.cache[POOL]
    })

    const open = async config => {
      connectionString = undefined
      await assert.rejects(new MsnodesqlPool(config)._poolCreate(), /no server/)
      return connectionString
    }

    it('writes Encrypt=Strict for Encrypt=strict', async () => {
      assert.match(await open('Server=localhost;Encrypt=strict'), /;Encrypt=Strict$/)
    })

    it('writes Encrypt=Strict for an encrypt option of strict', async () => {
      assert.match(await open({ server: 'localhost', options: { encrypt: 'strict' } }), /;Encrypt=Strict$/)
    })

    it('writes Encrypt=Yes for Encrypt=true', async () => {
      assert.match(await open('Server=localhost;Encrypt=true'), /;Encrypt=Yes$/)
    })

    it('writes Encrypt=No for Encrypt=false', async () => {
      assert.match(await open('Server=localhost;Encrypt=false'), /;Encrypt=No$/)
    })

    it('writes Encrypt=Yes for Encrypt=mandatory', async () => {
      assert.match(await open('Server=localhost;Encrypt=mandatory'), /;Encrypt=Yes$/)
    })

    it('writes Encrypt=No for Encrypt=optional', async () => {
      assert.match(await open('Server=localhost;Encrypt=optional'), /;Encrypt=No$/)
    })

    it('writes Encrypt=No when Encrypt is left out', async () => {
      assert.match(await open('Server=localhost'), /;Encrypt=No$/)
    })
  })
})

describe('connection string application intent option', () => {
  it('does not set readOnlyIntent when ApplicationIntent is left out', () => {
    const config = BasePool._parseConnectionString('Server=localhost')
    assert.strictEqual('readOnlyIntent' in config.options, false)
  })

  it('does not set readOnlyIntent when ApplicationIntent is empty', () => {
    const config = BasePool._parseConnectionString('Server=localhost;ApplicationIntent=;Database=db')
    assert.strictEqual('readOnlyIntent' in config.options, false)
    assert.strictEqual(config.database, 'db')
  })

  it('does not set readOnlyIntent when ApplicationIntent is only whitespace', () => {
    const config = BasePool._parseConnectionString('Server=localhost;ApplicationIntent={ }')
    assert.strictEqual('readOnlyIntent' in config.options, false)
  })

  for (const value of ['ReadOnly', 'readonly', 'READONLY', ' ReadOnly ', '{ ReadOnly }']) {
    it(`parses ApplicationIntent=${value} as read-only intent`, () => {
      const config = BasePool._parseConnectionString(`Server=localhost;ApplicationIntent=${value}`)
      assert.strictEqual(config.options.readOnlyIntent, true)
    })
  }

  for (const value of ['ReadWrite', 'readwrite']) {
    it(`parses ApplicationIntent=${value} as read-write intent`, () => {
      const config = BasePool._parseConnectionString(`Server=localhost;ApplicationIntent=${value}`)
      assert.strictEqual(config.options.readOnlyIntent, false)
    })
  }

  it('uses ApplicationIntent=ReadOnly in the tedious config', () => {
    const config = new ConnectionPool('Server=localhost;ApplicationIntent=ReadOnly')._config()
    assert.strictEqual(config.options.readOnlyIntent, true)
  })
})

describe('connection string empty values', () => {
  const keys = [
    'ApplicationIntent',
    'Connection Timeout',
    'ConnectRetryInterval',
    'Encrypt',
    'Max Pool Size',
    'Min Pool Size',
    'MultiSubnetFailover',
    'Packet Size',
    'ParseJSON',
    'Request Timeout',
    'Stream',
    'TrustServerCertificate',
    'UseUTC'
  ]

  for (const key of keys) {
    it(`parses an empty ${key} the same as a left-out ${key}`, () => {
      const expected = BasePool._parseConnectionString('Server=localhost')
      assert.deepStrictEqual(BasePool._parseConnectionString(`Server=localhost;${key}=`), expected)
      assert.deepStrictEqual(BasePool._parseConnectionString(`Server=localhost;${key}={ }`), expected)
    })
  }

  it('parses the pair after an empty number value', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Packet Size=;Database=db')
    assert.strictEqual('packetSize' in config.options, false)
    assert.strictEqual(config.database, 'db')
  })

  it('uses the tedious default when UseUTC is empty', () => {
    const config = new ConnectionPool('Server=localhost;UseUTC=')._config()
    assert.strictEqual('useUTC' in config.options, false)
  })

  it('parses Connection Timeout=30 as 30000 ms', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Connection Timeout=30')
    assert.strictEqual(config.connectionTimeout, 30000)
  })

  it('parses ConnectRetryInterval=5 as 5000 ms', () => {
    const config = BasePool._parseConnectionString('Server=localhost;ConnectRetryInterval=5')
    assert.strictEqual(config.options.connectionRetryInterval, 5000)
  })

  it('parses Max Pool Size=5 and Min Pool Size=2', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Max Pool Size=5;Min Pool Size=2')
    assert.deepStrictEqual(config.pool, { max: 5, min: 2 })
  })

  it('parses MultiSubnetFailover=true as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;MultiSubnetFailover=true')
    assert.strictEqual(config.options.multiSubnetFailover, true)
  })

  it('parses Packet Size=4096 as 4096', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Packet Size=4096')
    assert.strictEqual(config.options.packetSize, 4096)
  })

  it('parses Request Timeout=30000 as 30000', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Request Timeout=30000')
    assert.strictEqual(config.requestTimeout, 30000)
  })

  it('parses TrustServerCertificate=true as true', () => {
    const config = BasePool._parseConnectionString('Server=localhost;TrustServerCertificate=true')
    assert.strictEqual(config.options.trustServerCertificate, true)
  })
})

describe('connection string number values that are not a number', () => {
  const keys = [
    'Connection Timeout',
    'ConnectRetryInterval',
    'Max Pool Size',
    'Min Pool Size',
    'Packet Size',
    'Request Timeout'
  ]

  for (const key of keys) {
    it(`throws for ${key}=abc`, () => {
      assert.throws(() => BasePool._parseConnectionString(`Server=localhost;${key}=abc`), {
        name: 'Error',
        message: `Invalid value for connection string key "${key.toLowerCase()}": "abc" is not a number.`
      })
    })
  }

  it('ignores a number key that is not used', () => {
    const expected = BasePool._parseConnectionString('Server=localhost')
    assert.deepStrictEqual(BasePool._parseConnectionString('Server=localhost;Connection Lifetime=abc'), expected)
  })

  it('names the alias that the connection string uses', () => {
    assert.throws(() => BasePool._parseConnectionString('Server=localhost;Connect Timeout=abc'), {
      message: 'Invalid value for connection string key "connect timeout": "abc" is not a number.'
    })
  })

  it('throws from the ConnectionPool constructor', () => {
    assert.throws(() => new ConnectionPool('Server=localhost;Max Pool Size=undefined'), {
      message: 'Invalid value for connection string key "max pool size": "undefined" is not a number.'
    })
  })

  it('parses a value that starts with a number as that number', () => {
    const config = BasePool._parseConnectionString('Server=localhost;Connection Timeout=30s')
    assert.strictEqual(config.connectionTimeout, 30000)
  })
})

describe('connection string auth - base', () => {
  it('parses basic login', () => {
    const config = BasePool._parseConnectionString('Server=database.test.com;Database=test;User Id=test;Password=admin')
    assert.deepEqual(config, {
      database: 'test',
      options: {},
      password: 'admin',
      pool: {},
      port: 1433,
      server: 'database.test.com',
      user: 'test'
    })
  })

  it('parses basic login with explicit Sql Password as Authentication', () => {
    const config = BasePool._parseConnectionString('Authentication=Sql Password;Server=database.test.com;Database=test;User Id=test;Password=admin')
    assert.deepEqual(config, {
      authentication_type: 'default',
      database: 'test',
      options: {},
      password: 'admin',
      pool: {},
      port: 1433,
      server: 'database.test.com',
      user: 'test'
    })
  })

  it('parses active directory password', () => {
    const config = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Password;User Id=username;Password=password;Client Id=clientid;Tenant Id=tenantid;Encrypt=true')
    assert.deepEqual(config, {
      authentication_type: 'azure-active-directory-password',
      database: 'test',
      options: {
        encrypt: true
      },
      password: 'password',
      pool: {},
      port: 1433,
      server: '*.database.windows.net',
      user: 'username',
      clientId: 'clientid',
      tenantId: 'tenantid'
    })
  })

  it('parses active directory integrated token authentication', () => {
    const config = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;token=token;Encrypt=true')
    assert.deepEqual(config, {
      authentication_type: 'azure-active-directory-access-token',
      database: 'test',
      options: {
        encrypt: true
      },
      pool: {},
      port: 1433,
      server: '*.database.windows.net',
      token: 'token'
    })
  })

  it('parses active directory integrated client secret authentication', () => {
    const config = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;Client secret=clientsecret;Client Id=clientid;Tenant Id=tenantid;Encrypt=true')
    assert.deepEqual(config, {
      authentication_type: 'azure-active-directory-service-principal-secret',
      database: 'test',
      options: {
        encrypt: true
      },
      pool: {},
      port: 1433,
      server: '*.database.windows.net',
      clientId: 'clientid',
      tenantId: 'tenantid',
      clientSecret: 'clientsecret'
    })
  })

  it('parses active directory integrated managed service identity app vm', () => {
    const config = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;msi endpoint=msiendpoint;Client Id=clientid;Encrypt=true')
    assert.deepEqual(config, {
      authentication_type: 'azure-active-directory-msi-vm',
      database: 'test',
      options: {
        encrypt: true
      },
      pool: {},
      port: 1433,
      server: '*.database.windows.net',
      clientId: 'clientid',
      msiEndpoint: 'msiendpoint'
    })
  })

  it('parses active directory integrated managed service identity app service', () => {
    const config = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;msi endpoint=msiendpoint;Client Id=clientid;msi secret=msisecret;Encrypt=true')
    assert.deepEqual(config, {
      authentication_type: 'azure-active-directory-msi-app-service',
      database: 'test',
      options: {
        encrypt: true
      },
      pool: {},
      port: 1433,
      server: '*.database.windows.net',
      clientId: 'clientid',
      msiEndpoint: 'msiendpoint',
      msiSecret: 'msisecret'
    })
  })
})

describe('connection string auth - tedious', () => {
  it('parses basic login', () => {
    const baseConfig = BasePool._parseConnectionString('Server=database.test.com;Database=test;User Id=test;Password=admin')
    const config = new ConnectionPool(baseConfig)._config()
    assert.deepEqual(config, {
      server: 'database.test.com',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        database: 'test',
        port: 1433,
        connectTimeout: 15000,
        requestTimeout: 15000,
        tdsVersion: '7_4',
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'node-mssql'
      },
      authentication: {
        type: 'default',
        options: {
          userName: 'test',
          password: 'admin'
        }
      }
    })
  })

  it('parses basic login with explicit Sql Password as Authentication', () => {
    const baseConfig = BasePool._parseConnectionString('Authentication=Sql Password;Server=database.test.com;Database=test;User Id=test;Password=admin')
    const config = new ConnectionPool(baseConfig)._config()
    assert.deepEqual(config, {
      server: 'database.test.com',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        database: 'test',
        port: 1433,
        connectTimeout: 15000,
        requestTimeout: 15000,
        tdsVersion: '7_4',
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'node-mssql'
      },
      authentication: {
        type: 'default',
        options: {
          userName: 'test',
          password: 'admin'
        }
      }
    })
  })

  it('parses active directory password', () => {
    const baseConfig = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Password;User Id=username;Password=password;Client Id=clientid;Tenant Id=tenantid;Encrypt=true')
    const config = new ConnectionPool(baseConfig)._config()
    assert.deepEqual(config, {
      server: '*.database.windows.net',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        database: 'test',
        port: 1433,
        connectTimeout: 15000,
        requestTimeout: 15000,
        tdsVersion: '7_4',
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'node-mssql'
      },
      authentication: {
        type: 'azure-active-directory-password',
        options: {
          userName: 'username',
          password: 'password',
          clientId: 'clientid',
          tenantId: 'tenantid'
        }
      }
    })
  })

  it('parses active directory integrated token authentication', () => {
    const baseConfig = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;token=token;Encrypt=true')
    const config = new ConnectionPool(baseConfig)._config()
    assert.deepEqual(config, {
      server: '*.database.windows.net',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        database: 'test',
        port: 1433,
        connectTimeout: 15000,
        requestTimeout: 15000,
        tdsVersion: '7_4',
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'node-mssql'
      },
      authentication: {
        type: 'azure-active-directory-access-token',
        options: {
          token: 'token'
        }
      }
    })
  })

  it('parses active directory integrated client secret authentication', () => {
    const baseConfig = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;Client secret=clientsecret;Client Id=clientid;Tenant Id=tenantid;Encrypt=true')
    const config = new ConnectionPool(baseConfig)._config()
    assert.deepEqual(config, {
      server: '*.database.windows.net',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        database: 'test',
        port: 1433,
        connectTimeout: 15000,
        requestTimeout: 15000,
        tdsVersion: '7_4',
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'node-mssql'
      },
      authentication: {
        type: 'azure-active-directory-service-principal-secret',
        options: {
          clientId: 'clientid',
          clientSecret: 'clientsecret',
          tenantId: 'tenantid'
        }
      }
    })
  })

  it('parses active directory integrated managed service identity app vm', () => {
    const baseConfig = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;msi endpoint=msiendpoint;Client Id=clientid;Encrypt=true')
    const config = new ConnectionPool(baseConfig)._config()
    assert.deepEqual(config, {
      server: '*.database.windows.net',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        database: 'test',
        port: 1433,
        connectTimeout: 15000,
        requestTimeout: 15000,
        tdsVersion: '7_4',
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'node-mssql'
      },
      authentication: {
        type: 'azure-active-directory-msi-vm',
        options: {
          clientId: 'clientid',
          msiEndpoint: 'msiendpoint'
        }
      }
    })
  })

  it('parses active directory integrated managed service identity app service', () => {
    const baseConfig = BasePool._parseConnectionString('Server=*.database.windows.net;Database=test;Authentication=Active Directory Integrated;msi endpoint=msiendpoint;Client Id=clientid;msi secret=msisecret;Encrypt=true')
    const config = new ConnectionPool(baseConfig)._config()
    assert.deepEqual(config, {
      server: '*.database.windows.net',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        database: 'test',
        port: 1433,
        connectTimeout: 15000,
        requestTimeout: 15000,
        tdsVersion: '7_4',
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'node-mssql'
      },
      authentication: {
        type: 'azure-active-directory-msi-app-service',
        options: {
          clientId: 'clientid',
          msiEndpoint: 'msiendpoint',
          msiSecret: 'msisecret'
        }
      }
    })
  })

  describe('TVP declaration with schema', () => {
    const tds = require('tedious')

    it('tedious includes schema in TVP declaration', () => {
      const tvp = new sql.Table('AI.UDT_StringArray')
      tvp.columns.add('Name', sql.NVarChar(128), { nullable: false })
      tvp.rows.add('TestValue1')

      const tvpValue = {
        name: tvp.name,
        schema: tvp.schema,
        columns: [],
        rows: tvp.rows
      }

      assert.strictEqual(tvp.name, 'UDT_StringArray')
      assert.strictEqual(tvp.schema, 'AI')

      const req = new tds.Request('SELECT 1')
      req.addParameter('InputList', tds.TYPES.TVP, tvpValue)
      const paramsStr = req.makeParamsParameter(req.parameters)
      assert.strictEqual(paramsStr, '@InputList AI.UDT_StringArray readonly')
    })

    it('tedious TVP works without schema', () => {
      const tvp = new sql.Table('UDT_StringArray')
      tvp.columns.add('Name', sql.NVarChar(128), { nullable: false })

      const tvpValue = {
        name: tvp.name,
        schema: tvp.schema,
        columns: [],
        rows: tvp.rows
      }

      assert.strictEqual(tvp.name, 'UDT_StringArray')
      assert.strictEqual(tvp.schema, null)

      const req = new tds.Request('SELECT 1')
      req.addParameter('InputList', tds.TYPES.TVP, tvpValue)
      const paramsStr = req.makeParamsParameter(req.parameters)
      assert.strictEqual(paramsStr, '@InputList UDT_StringArray readonly')
    })
  })

  describe('msnodesqlv8 TVP declaration', () => {
    const { declare, TYPES } = require('../../lib/datatypes')

    it('includes schema in TVP declaration when tvpType is schema-qualified', () => {
      // msnodesqlv8 uses declare() from datatypes.js, which uses tvpType
      // When tvpType includes the schema, the declaration is correct
      const result = declare(TYPES.TVP, { tvpType: 'AI.UDT_StringArray' })
      assert.strictEqual(result, 'AI.UDT_StringArray readonly')
    })

    it('works without schema in tvpType', () => {
      const result = declare(TYPES.TVP, { tvpType: 'UDT_StringArray' })
      assert.strictEqual(result, 'UDT_StringArray readonly')
    })
  })

  describe('sql_variant declaration', () => {
    it('should declare sql.Variant as sql_variant', () => {
      assert.strictEqual(declare(sql.Variant), 'sql_variant')
    })

    it('should declare a sql.Variant column of a table as sql_variant', () => {
      const table = new sql.Table('#t')
      table.columns.add('v', sql.Variant, { nullable: true })
      assert.strictEqual(table.declare(), 'create table [#t] ([v] sql_variant null)')
    })
  })

  describe('TVP sql_variant validation', () => {
    it('throws a clear error when a TVP column uses sql_variant', (done) => {
      const tvp = new sql.Table('dbo.GridFilter')
      tvp.columns.add('FieldName', sql.NVarChar(128))
      tvp.columns.add('Value1', sql.Variant)

      const Request = require('../../lib/tedious/request')
      const fakeConn = { on: () => {}, removeListener: () => {} }
      const mockPool = {
        config: {},
        connected: true,
        acquire: (req, cb) => cb(null, fakeConn, {}),
        release: () => {}
      }
      const req = new Request(mockPool)
      req.input('Filters', tvp)

      req.query('SELECT 1', (err) => {
        assert.ok(err, 'Expected an error')
        assert.ok(err.message.includes('sql_variant'), `Error message should mention sql_variant, got: ${err.message}`)
        assert.ok(err.message.includes('Value1'), `Error message should mention column name, got: ${err.message}`)
        done()
      })
    })
  })

  describe('_poolValidate', () => {
    // Reset Promise in case earlier tests replaced it (e.g. FakePromise)
    before(() => { sql.Promise = Promise })

    function createMockConnection (overrides = {}) {
      return {
        closed: false,
        hasError: false,
        STATE: { LOGGED_IN: 'LoggedIn' },
        state: { name: 'LoggedIn' },
        socket: { destroyed: false, writable: true },
        ...overrides
      }
    }

    function createPool (validateConnection) {
      return new ConnectionPool({ validateConnection })
    }

    it('returns false for null connection', () => {
      const pool = createPool(true)
      assert.strictEqual(pool._poolValidate(null), false)
    })

    it('returns false for closed connection', () => {
      const pool = createPool(true)
      assert.strictEqual(pool._poolValidate(createMockConnection({ closed: true })), false)
    })

    it('returns false for errored connection', () => {
      const pool = createPool(true)
      assert.strictEqual(pool._poolValidate(createMockConnection({ hasError: true })), false)
    })

    it('returns true without validation when validateConnection is false', () => {
      const pool = createPool(false)
      assert.strictEqual(pool._poolValidate(createMockConnection()), true)
    })

    it('socket mode: returns true for healthy connection', () => {
      const pool = createPool('socket')
      const conn = createMockConnection()
      conn.STATE.LOGGED_IN = conn.state
      assert.strictEqual(pool._poolValidate(conn), true)
    })

    it('socket mode: returns false when state is not LOGGED_IN', () => {
      const pool = createPool('socket')
      const conn = createMockConnection()
      conn.state = { name: 'SentLogin7WithStandardLogin' }
      assert.strictEqual(pool._poolValidate(conn), false)
    })

    it('socket mode: returns false when socket is destroyed', () => {
      const pool = createPool('socket')
      const conn = createMockConnection()
      conn.STATE.LOGGED_IN = conn.state
      conn.socket = { destroyed: true, writable: false }
      assert.strictEqual(pool._poolValidate(conn), false)
    })

    it('socket mode: returns false when socket is not writable', () => {
      const pool = createPool('socket')
      const conn = createMockConnection()
      conn.STATE.LOGGED_IN = conn.state
      conn.socket = { destroyed: false, writable: false }
      assert.strictEqual(pool._poolValidate(conn), false)
    })

    it('socket mode: returns false when socket is null', () => {
      const pool = createPool('socket')
      const conn = createMockConnection()
      conn.STATE.LOGGED_IN = conn.state
      conn.socket = null
      assert.strictEqual(pool._poolValidate(conn), false)
    })

    it('query mode: returns a promise (SELECT 1)', () => {
      const pool = createPool(true)
      const conn = createMockConnection()
      conn.execSql = (req) => {
        req.callback(null)
      }
      const result = pool._poolValidate(conn)
      assert.ok(result instanceof Promise || (result && typeof result.then === 'function'))
      return Promise.resolve(result).then(valid => {
        assert.strictEqual(valid, true)
      })
    })

    it('query mode: resolves false on error', () => {
      const pool = createPool(true)
      const conn = createMockConnection()
      conn.execSql = (req) => {
        req.callback(new Error('connection lost'))
      }
      const result = pool._poolValidate(conn)
      return Promise.resolve(result).then(valid => {
        assert.strictEqual(valid, false)
      })
    })
  })

  describe('per-request requestTimeout overrides', () => {
    const BaseRequest = require('../../lib/base/request')
    const BaseTransaction = require('../../lib/base/transaction')
    const BasePreparedStatement = require('../../lib/base/prepared-statement')

    describe('Request', () => {
      it('stores valid requestTimeout override', () => {
        const req = new BaseRequest(null, { requestTimeout: 5000 })
        assert.strictEqual(req.overrides.requestTimeout, 5000)
      })

      it('accepts zero as a valid timeout', () => {
        const req = new BaseRequest(null, { requestTimeout: 0 })
        assert.strictEqual(req.overrides.requestTimeout, 0)
      })

      it('ignores NaN', () => {
        const req = new BaseRequest(null, { requestTimeout: NaN })
        assert.strictEqual(req.overrides.requestTimeout, undefined)
      })

      it('ignores Infinity', () => {
        const req = new BaseRequest(null, { requestTimeout: Infinity })
        assert.strictEqual(req.overrides.requestTimeout, undefined)
      })

      it('ignores negative values', () => {
        const req = new BaseRequest(null, { requestTimeout: -1 })
        assert.strictEqual(req.overrides.requestTimeout, undefined)
      })

      it('ignores non-number values', () => {
        const req = new BaseRequest(null, { requestTimeout: '5000' })
        assert.strictEqual(req.overrides.requestTimeout, undefined)
      })

      it('defaults to empty overrides when none provided', () => {
        const req = new BaseRequest(null)
        assert.deepStrictEqual(req.overrides, {})
      })
    })

    describe('Transaction', () => {
      it('stores valid requestTimeout override', () => {
        const tx = new BaseTransaction(null, { requestTimeout: 10000 })
        assert.strictEqual(tx.overrides.requestTimeout, 10000)
      })

      it('ignores invalid overrides', () => {
        const tx = new BaseTransaction(null, { requestTimeout: NaN })
        assert.strictEqual(tx.overrides.requestTimeout, undefined)
      })

      it('cascades overrides to request when no per-request config given', () => {
        const pool = new ConnectionPool({ server: 'localhost' })
        const tx = pool.transaction({ requestTimeout: 10000 })
        const req = tx.request()
        assert.strictEqual(req.overrides.requestTimeout, 10000)
      })

      it('per-request config overrides transaction overrides', () => {
        const pool = new ConnectionPool({ server: 'localhost' })
        const tx = pool.transaction({ requestTimeout: 10000 })
        const req = tx.request({ requestTimeout: 3000 })
        assert.strictEqual(req.overrides.requestTimeout, 3000)
      })

      it('per-request config merges with transaction overrides', () => {
        const pool = new ConnectionPool({ server: 'localhost' })
        const tx = pool.transaction({ requestTimeout: 10000 })
        const req = tx.request({})
        assert.strictEqual(req.overrides.requestTimeout, 10000)
      })

      it('per-request config that is not valid keeps transaction overrides', () => {
        const pool = new ConnectionPool({ server: 'localhost' })
        const tx = pool.transaction({ requestTimeout: 10000 })
        const req = tx.request({ requestTimeout: -1 })
        assert.strictEqual(req.overrides.requestTimeout, 10000)
      })

      it('cascades overrides to a request made with new Request(transaction)', () => {
        const tx = new sql.Transaction(new ConnectionPool({ server: 'localhost' }), { requestTimeout: 10000 })
        assert.strictEqual(new sql.Request(tx).overrides.requestTimeout, 10000)
      })

      it('per-request overrides of new Request(transaction) override transaction overrides', () => {
        const tx = new sql.Transaction(new ConnectionPool({ server: 'localhost' }), { requestTimeout: 10000 })
        assert.strictEqual(new sql.Request(tx, { requestTimeout: 3000 }).overrides.requestTimeout, 3000)
      })

      it('cascades overrides to a prepared statement made with new PreparedStatement(transaction)', () => {
        const tx = new sql.Transaction(new ConnectionPool({ server: 'localhost' }), { requestTimeout: 10000 })
        assert.strictEqual(new sql.PreparedStatement(tx).overrides.requestTimeout, 10000)
      })

      it('per-statement overrides of new PreparedStatement(transaction) override transaction overrides', () => {
        const tx = new sql.Transaction(new ConnectionPool({ server: 'localhost' }), { requestTimeout: 10000 })
        assert.strictEqual(new sql.PreparedStatement(tx, { requestTimeout: 3000 }).overrides.requestTimeout, 3000)
      })

      it('does not change transaction overrides through a request', () => {
        const tx = new sql.Transaction(new ConnectionPool({ server: 'localhost' }), { requestTimeout: 10000 })
        new sql.Request(tx, { requestTimeout: 3000 }).overrides.requestTimeout = 1
        assert.deepStrictEqual(tx.overrides, { requestTimeout: 10000 }, 'a request should have a copy of the transaction overrides')
      })
    })

    describe('PreparedStatement', () => {
      it('stores valid requestTimeout override', () => {
        const ps = new BasePreparedStatement(null, { requestTimeout: 8000 })
        assert.strictEqual(ps.overrides.requestTimeout, 8000)
      })

      it('ignores invalid overrides', () => {
        const ps = new BasePreparedStatement(null, { requestTimeout: -100 })
        assert.strictEqual(ps.overrides.requestTimeout, undefined)
      })

      it('has no overrides on a pool when none provided', () => {
        assert.deepStrictEqual(new BasePreparedStatement(new ConnectionPool({ server: 'localhost' })).overrides, {})
      })

      it('cascades overrides to its requests', () => {
        const ps = new BasePreparedStatement(new ConnectionPool({ server: 'localhost' }), { requestTimeout: 8000 })
        assert.strictEqual(new sql.Request(ps).overrides.requestTimeout, 8000)
      })
    })
  })

  describe('PreparedStatement streaming', () => {
    const BasePreparedStatement = require('../../lib/base/prepared-statement')
    const ConnectionPool = require('../../lib/tedious/connection-pool')

    it('execute does not throw when stream=true and no callback provided', (done) => {
      const pool = new ConnectionPool({ server: 'localhost' })
      const ps = new BasePreparedStatement(pool)
      ps.stream = true
      ps.prepared = true
      ps._handle = 1

      // Should not throw TypeError — returns the inner Request
      const req = ps.execute({})
      assert.ok(req, 'execute() should return the inner Request')
      // The request will error (no connection) — that's fine,
      // the point is it doesn't throw TypeError
      req.on('error', () => done())
    })
  })

  describe('Request readable stream', () => {
    const BaseRequest = require('../../lib/base/request')

    it('resumes the request once the stream is destroyed', () => {
      const req = new BaseRequest(null)
      const readableStream = req.toReadableStream({ highWaterMark: 1 })
      req.emit('row', { a: 1 })
      req.emit('row', { a: 2 })
      assert.strictEqual(req.paused, true, 'the request should be paused while nothing reads the stream')

      readableStream.destroy()
      assert.strictEqual(req.paused, false, 'destroying the stream should resume the request')

      req.emit('row', { a: 3 })
      assert.strictEqual(req.paused, false, 'the request should stay resumed while it sends the rest of its rows')
      req.emit('done')
    })

    it('runs a destroy hook passed in the stream options', done => {
      const failure = new Error('the destination failed')
      const cleanupFailure = new Error('the cleanup failed')
      const calls = []
      const errors = []
      const req = new BaseRequest(null)
      const readableStream = req.toReadableStream({
        highWaterMark: 1,
        destroy (error, callback) {
          calls.push({ stream: this, error, paused: req.paused })
          callback(cleanupFailure)
        }
      })
      readableStream.on('error', err => errors.push(err))
      readableStream.on('close', () => {
        assert.strictEqual(calls.length, 1, 'the hook should run once')
        assert.strictEqual(calls[0].stream, readableStream, 'the hook should run with the stream as `this`')
        assert.strictEqual(calls[0].error, failure, 'the hook should be given the error the stream was destroyed with')
        assert.strictEqual(calls[0].paused, false, 'the request should be resumed before the hook runs')
        assert.deepStrictEqual(errors, [cleanupFailure], 'the stream should emit the error the hook passed on')
        done()
      })

      readableStream.destroy(failure)
    })

    it('takes null stream options as no options', () => {
      const req = new BaseRequest(null)
      const readableStream = req.toReadableStream(null)
      assert.strictEqual(readableStream.readableObjectMode, true, 'the stream should be an object-mode stream')
      readableStream.destroy()
      assert.strictEqual(req.paused, false, 'destroying the stream should resume the request')
    })

    it('leaves a finished request alone when the stream is destroyed', () => {
      const req = new BaseRequest(null)
      const readableStream = req.toReadableStream({ highWaterMark: 1 })
      req.emit('row', { a: 1 })
      req.emit('done')

      readableStream.destroy()
      assert.strictEqual(req.paused, true, 'a request that has finished should not be resumed')
    })

    it('ends the stream with the request\'s first error', done => {
      const first = new Error('first')
      const errors = []
      const req = new BaseRequest(null)
      const readableStream = req.toReadableStream()
      readableStream.on('error', err => errors.push(err))
      readableStream.on('close', () => {
        assert.deepStrictEqual(errors, [first], 'the stream should be sent the first error only')
        assert.strictEqual(req.paused, false, 'the request should be resumed to run to the end')
        done()
      })

      req.emit('error', first)
      req.emit('row', { a: 1 })
      req.emit('error', new Error('second'))
      req.emit('done')
    })

    it('leaves a cancelled request to its driver when the stream is destroyed', () => {
      const req = new BaseRequest(null)
      const readableStream = req.toReadableStream({ highWaterMark: 1 })
      const errors = []
      readableStream.on('error', err => errors.push(err))
      req.emit('row', { a: 1 })
      assert.strictEqual(req.paused, true, 'the request should be paused while nothing reads the stream')

      req.emit('error', new sql.RequestError('Canceled.', 'ECANCEL'))
      assert.strictEqual(readableStream.destroyed, true, 'the cancel should destroy the stream')
      assert.strictEqual(req.paused, true, 'a cancelled request should be left for its driver to stop')
    })

    describe('releases a piped request whose destination will not read any more', () => {
      // the rest of a running request's rows, more than the stream buffers
      const sendTheRest = (req) => {
        for (let a = 100; a < 150; a++) req.emit('row', { a })
      }

      it('when the destination fails while the request is held back', done => {
        const failure = new Error('the destination failed')
        const errors = []
        let finishWrite
        const destination = new Writable({
          objectMode: true,
          highWaterMark: 1,
          write (row, encoding, callback) {
            // the first write never completes until the destination fails
            finishWrite = callback
          }
        })
        destination.on('error', err => errors.push(err))
        const req = new BaseRequest(null)
        req.pipe(destination)

        setImmediate(() => {
          for (let a = 0; a < 30; a++) req.emit('row', { a })
          assert.strictEqual(req.paused, true, 'the request should be held back while the destination is full')

          finishWrite(failure)
          setImmediate(() => {
            assert.deepStrictEqual(errors, [failure], 'the destination should report its own failure')
            sendTheRest(req)
            assert.strictEqual(req.paused, false, 'the request should not be held back once nothing reads its rows')
            req.emit('done')
            done()
          })
        })
      })

      it('when the destination fails without emitting close', done => {
        const failure = new Error('the destination failed')
        const destination = new Writable({
          objectMode: true,
          highWaterMark: 1,
          autoDestroy: false,
          emitClose: false,
          write (row, encoding, callback) {
            callback(failure)
          }
        })
        const req = new BaseRequest(null)
        destination.on('error', () => setImmediate(() => {
          sendTheRest(req)
          assert.strictEqual(req.paused, false, 'the request should not be held back once nothing reads its rows')
          req.emit('done')
          done()
        }))

        req.pipe(destination)
        req.emit('row', { a: 0 })
      })

      it('when the destination is already destroyed', () => {
        const destination = new Writable({
          objectMode: true,
          write (row, encoding, callback) {
            callback()
          }
        })
        destination.destroy()
        const req = new BaseRequest(null)

        req.pipe(destination)
        sendTheRest(req)
        assert.strictEqual(req.paused, false, 'the request should not be held back once nothing reads its rows')
        req.emit('done')
      })
    })

    it('leaves the errors of a pipe() destination to the caller', () => {
      const writable = () => new Writable({
        objectMode: true,
        write (row, encoding, callback) {
          callback()
        }
      })
      const plain = writable()
      new Readable({ objectMode: true, read () {} }).pipe(plain)
      const destination = writable()
      new BaseRequest(null).pipe(destination)
      assert.strictEqual(destination.listenerCount('error'), plain.listenerCount('error'), 'pipe() should add no error listener of its own, so an unhandled destination error is still thrown')
    })

    it('destroys the destination of pipe() with the request\'s first error', done => {
      const first = new Error('first')
      const errors = []
      const destination = new Writable({
        objectMode: true,
        write (row, encoding, callback) {
          callback()
        }
      })
      destination.on('error', err => errors.push(err))
      destination.on('close', () => {
        assert.deepStrictEqual(errors, [first], 'the destination should be sent the first error only')
        assert.strictEqual(destination.errored, first, 'the destination should be destroyed with the first error')
        done()
      })

      const req = new BaseRequest(null)
      req.pipe(destination)
      req.emit('error', first)
      req.emit('row', { a: 1 })
      req.emit('error', new Error('second'))
      req.emit('done')
    })
  })

  describe('Transaction default isolation level', () => {
    const BaseTransaction = require('../../lib/base/transaction')

    afterEach(() => {
      delete sql.Transaction.defaultIsolationLevel
      BaseTransaction.defaultIsolationLevel = sql.ISOLATION_LEVEL.READ_COMMITTED
    })

    it('should use the default set on sql.Transaction', () => {
      sql.Transaction.defaultIsolationLevel = sql.ISOLATION_LEVEL.SERIALIZABLE
      assert.strictEqual(new sql.Transaction().isolationLevel, sql.ISOLATION_LEVEL.SERIALIZABLE, 'a new transaction should take the default set on sql.Transaction')
    })

    it('should use the default set on the base class', () => {
      BaseTransaction.defaultIsolationLevel = sql.ISOLATION_LEVEL.SNAPSHOT
      assert.strictEqual(new sql.Transaction().isolationLevel, sql.ISOLATION_LEVEL.SNAPSHOT, 'a new transaction should take the default set on the base class')
    })

    it('should use the default set on a subclass of sql.Transaction', () => {
      class MyTransaction extends sql.Transaction {}
      MyTransaction.defaultIsolationLevel = sql.ISOLATION_LEVEL.REPEATABLE_READ
      assert.strictEqual(new MyTransaction().isolationLevel, sql.ISOLATION_LEVEL.REPEATABLE_READ, 'a new transaction should take the default set on its own class')
      assert.strictEqual(new sql.Transaction().isolationLevel, sql.ISOLATION_LEVEL.READ_COMMITTED, 'the default set on a subclass should not change the default of sql.Transaction')
    })
  })

  describe('RequestError number', () => {
    const tds = require('tedious')

    for (const code of ['ETIMEOUT', 'ECANCEL', 'EPARAM', 'EINVALIDSTATE', 'ECONNRESET']) {
      it(`should have no number for a tedious ${code} error`, () => {
        const err = new sql.RequestError(new tds.RequestError('failed', code), 'EREQUEST')
        assert.strictEqual(err.code, code, 'the error should keep the code of the tedious error')
        assert.strictEqual(err.number, undefined, 'an error that did not come from SQL Server should have no error number')
      })
    }

    it('should have no number for an error of this library', () => {
      const cause = new sql.MSSQLError('Invalid parameter name.', 'EINJECT')
      assert.strictEqual(new sql.RequestError(cause, 'EREQUEST').number, undefined, 'an error that did not come from SQL Server should have no error number')
    })

    it('should take the number of a SQL Server error from tedious', () => {
      const cause = new Error("Invalid object name 'x'.")
      cause.info = { number: 208, state: 1, class: 16, lineNumber: 1, serverName: 'server', procName: '' }
      assert.strictEqual(new sql.RequestError(cause, 'EREQUEST').number, 208)
    })

    it('should take the number of a SQL Server error from msnodesqlv8', () => {
      // msnodesqlv8 gives the native error number as `code`
      const cause = Object.assign(new Error("Invalid object name 'x'."), { code: 208, sqlstate: '42S02', severity: 16, lineNumber: 1, serverName: 'server', procName: '' })
      const err = new sql.RequestError(cause, 'EREQUEST')
      assert.strictEqual(err.number, 208)
      assert.strictEqual(err.state, '42S02')
    })
  })

  describe('Transaction EABORT originalError', () => {
    const BaseTransaction = require('../../lib/base/transaction')

    it('commit on aborted transaction returns EABORT with originalError', (done) => {
      const tx = new BaseTransaction(null)
      tx._aborted = true
      const reason = new Error('deadlock victim')
      reason.code = 'EREQUEST'
      tx._abortReason = reason

      tx.commit((err) => {
        assert.ok(err)
        assert.strictEqual(err.code, 'EABORT')
        assert.strictEqual(err.message, 'Transaction has been aborted.')
        assert.strictEqual(err.originalError, reason)
        assert.strictEqual(err.originalError.message, 'deadlock victim')
        done()
      })
    })

    it('rollback on aborted transaction returns EABORT with originalError', (done) => {
      const tx = new BaseTransaction(null)
      tx._aborted = true
      const reason = new Error('constraint violation')
      tx._abortReason = reason

      tx.rollback((err) => {
        assert.ok(err)
        assert.strictEqual(err.code, 'EABORT')
        assert.strictEqual(err.message, 'Transaction has been aborted.')
        assert.strictEqual(err.originalError, reason)
        done()
      })
    })

    it('commit on aborted transaction without _abortReason omits originalError', (done) => {
      const tx = new BaseTransaction(null)
      tx._aborted = true

      tx.commit((err) => {
        assert.ok(err)
        assert.strictEqual(err.code, 'EABORT')
        assert.strictEqual(err.originalError, undefined)
        done()
      })
    })

    it('_abortReason is reset on begin', (done) => {
      const tx = new BaseTransaction({ connected: true })
      tx._beginTransaction = callback => setImmediate(callback)
      tx._abortReason = new Error('old reason')
      tx._begin(undefined, (err) => {
        assert.ifError(err)
        assert.strictEqual(tx._abortReason, null)
        assert.strictEqual(tx._aborted, false)
        done()
      })
    })

    describe('tedious, when the server rolls the transaction back', () => {
      const { EventEmitter } = require('node:events')
      const TediousTransaction = require('../../lib/tedious/transaction')

      const MESSAGE = 'Divide by zero error encountered.'

      before(() => { sql.Promise = Promise })

      // stands in for a tedious connection on which each request fails with a server error
      // that has the server roll the transaction back
      const connect = () => {
        const connection = new EventEmitter()
        const fail = request => setImmediate(() => {
          connection.emit('errorMessage', { message: MESSAGE, number: 8134, state: 1, class: 16 })
          connection.emit('rollbackTransaction')
          request.callback(new Error(MESSAGE))
        })
        return Object.assign(connection, {
          // the TDS version tedious records from the login, which decides how a transaction
          // name is sent
          config: { options: { tdsVersion: '7_4' } },
          beginTransaction (callback) { setImmediate(callback) },
          callProcedure: fail,
          execSql: fail
        })
      }

      const lend = connection => {
        const pool = new BasePool({})
        pool._connected = true
        pool._acquire = () => Promise.resolve(connection)
        pool.release = () => pool
        return pool
      }

      // leaves the statement as prepare() does: holding the connection of the transaction
      const prepare = tx => new Promise((resolve, reject) => {
        const ps = new sql.PreparedStatement(tx)
        tx.acquire(ps, (err, connection, config) => {
          if (err) return reject(err)
          ps._acquiredConnection = connection
          ps._acquiredConfig = config
          ps._handle = 1
          ps.prepared = true
          resolve(ps)
        })
      })

      const RUNNERS = [
        ['a request', tx => tx.request().query('select 1 / 0')],
        ['a request of a prepared statement', tx => prepare(tx).then(ps => ps.execute({}))]
      ]

      for (const [runner, run] of RUNNERS) {
        it(`should keep the error of ${runner} as the reason for the EABORT error`, async () => {
          const tx = new TediousTransaction(lend(connect()))
          await tx.begin()

          await assert.rejects(run(tx), { message: MESSAGE })

          for (const method of ['commit', 'rollback']) {
            await assert.rejects(tx[method](), err => {
              assert.strictEqual(err.code, 'EABORT')
              assert.strictEqual(err.originalError && err.originalError.message, MESSAGE, `${method}() should give the server error as originalError`)
              return true
            })
          }
        })
      }

      it('should keep the error of a prepared statement as the reason for the EABORT error of its next execute()', async () => {
        const tx = new TediousTransaction(lend(connect()))
        await tx.begin()
        const ps = await prepare(tx)

        let reason
        await assert.rejects(ps.execute({}), err => {
          assert.strictEqual(err.number, 8134)
          reason = err
          return true
        })

        // the transaction has given its connection back, so the statement does not use it again
        await assert.rejects(ps.execute({}), err => {
          assert.ok(err instanceof sql.TransactionError, `execute() should reject with a TransactionError, got ${err.name}`)
          assert.strictEqual(err.code, 'EABORT')
          assert.strictEqual(err.originalError, reason, `execute() should give the server error as originalError, got ${err.originalError}`)
          return true
        })
      })
    })
  })
})

describe('error codes', () => {
  it('should reject begin() with EARGS for an invalid isolation level', async () => {
    await assert.rejects(new sql.Transaction().begin(99), { name: 'TransactionError', code: 'EARGS', message: 'Invalid isolation level.' })
  })

  it('should throw EARGS from begin() with a callback for an invalid isolation level', () => {
    assert.throws(() => new sql.Transaction().begin(99, () => {}), { name: 'TransactionError', code: 'EARGS', message: 'Invalid isolation level.' })
  })

  // 0 is not one of sql.ISOLATION_LEVEL, so it is not read as "no level"
  for (const level of [0, NaN, false, '']) {
    it(`should reject begin(${typeof level === 'string' ? "''" : level}) with EARGS`, async () => {
      await assert.rejects(new sql.Transaction().begin(level), { name: 'TransactionError', code: 'EARGS', message: 'Invalid isolation level.' })
      assert.throws(() => new sql.Transaction().begin(level, () => {}), { name: 'TransactionError', code: 'EARGS', message: 'Invalid isolation level.' })
    })
  }

  for (const level of [0, undefined, null, 99, '2', 2.5]) {
    it(`should give an isolationLevel property of ${typeof level === 'string' ? `'${level}'` : level} to the begin() callback as EARGS`, done => {
      const tx = new sql.Transaction()
      tx.isolationLevel = level
      tx.begin(err => {
        try {
          assert.ok(err instanceof sql.TransactionError, `the callback should be given a TransactionError, got ${err && err.name}`)
          assert.strictEqual(err.code, 'EARGS', 'the error should have a code')
          assert.strictEqual(err.message, 'Invalid isolation level.', 'the error should be about the isolation level')
          done()
        } catch (err) {
          done(err)
        }
      })
    })
  }

  it('should throw EARGS for the useColumnNames option', () => {
    assert.throws(() => new sql.ConnectionPool({ server: 'localhost', options: { useColumnNames: false } }), { name: 'MSSQLError', code: 'EARGS' })
  })

  describe('a tedious login error in an AggregateError', () => {
    const tds = require('tedious')
    const { connect } = tds.Connection.prototype

    // tedious connections whose connect() fails with the given error, without a server
    const failConnectWith = loginError => {
      tds.Connection.prototype.connect = function (callback) { setImmediate(callback, loginError) }
    }

    afterEach(() => {
      tds.Connection.prototype.connect = connect
    })

    it('should take the code and message of its first error', async () => {
      // what tedious fails a login with when a token credential cannot give a token
      const reason = new Error('the credential has no token')
      const loginError = new AggregateError([new tds.ConnectionError('Security token could not be authenticated or authorized.', 'EFEDAUTH'), reason])
      failConnectWith(loginError)

      await assert.rejects(new ConnectionPool({ server: 'localhost' })._poolCreate(), err => {
        assert.strictEqual(err.name, 'ConnectionError')
        assert.strictEqual(err.code, 'EFEDAUTH')
        assert.strictEqual(err.message, 'Security token could not be authenticated or authorized.')
        assert.strictEqual(err.originalError, loginError, 'the AggregateError should be the originalError, so that its other errors can be read')
        return true
      })
    })

    it('should keep the message of an AggregateError that has one', async () => {
      failConnectWith(new AggregateError([new tds.ConnectionError('first', 'ESOCKET')], 'Could not connect'))

      await assert.rejects(new ConnectionPool({ server: 'localhost' })._poolCreate(), { name: 'ConnectionError', code: 'ESOCKET', message: 'Could not connect' })
    })
  })
})

describe('errors from the server (tedious)', () => {
  const { EventEmitter } = require('node:events')
  const tds = require('tedious')
  const Request = require('../../lib/tedious/request')

  before(() => { sql.Promise = Promise })

  // what the connection emits for an error from the server
  const serverError = message => ({ message, number: 50000, state: 1, class: 16, lineNumber: 1 })

  // what tedious 15+ calls a request back with when the server sent errors with `messages`
  const reported = messages => {
    const errors = messages.map(message => Object.assign(new tds.RequestError(message, 'EREQUEST'), { number: 50000 }))
    return errors.length > 1 ? new AggregateError(errors) : errors[0]
  }

  // stands in for a tedious connection that answers each request, or bulk load, with an error
  // from the server for each of `messages`, and then calls it back with `err`
  const connect = (messages, err = reported(messages)) => {
    const connection = Object.assign(new EventEmitter(), { cancel () {} })
    connection.execSql = connection.execSqlBatch = connection.callProcedure = connection.execBulkLoad = request => setImmediate(() => {
      for (const message of messages) connection.emit('errorMessage', serverError(message))
      request.callback(err, 0)
    })
    connection.newBulkLoad = (table, options, callback) => ({ callback, addColumn () {} })
    return connection
  }

  // a pool that lends `connection`
  const lend = connection => {
    const pool = new BasePool({})
    pool._connected = true
    pool._acquire = () => Promise.resolve(connection)
    pool.release = () => pool
    return pool
  }

  // a request on a connection that answers as `connect` says
  const requestTo = (...answer) => new Request(lend(connect(...answer)))

  // runs `method` on `request`, and bulk() with a table of one row. With 'bulk-create', the
  // table has `create` set, so the errors come from the `create table` statement
  const run = (method, request) => {
    if (!method.startsWith('bulk')) return request[method](method === 'execute' ? 'sp_test' : 'select 1')
    const table = new sql.Table('t')
    table.create = method === 'bulk-create'
    table.columns.add('a', sql.Int, { nullable: true })
    table.rows.add(1)
    return request.bulk(table)
  }

  // the error should be the last error from the server, after the ones before it, each once
  const isLastOf = messages => err => {
    assert.ok(err instanceof sql.RequestError, `the error should be a RequestError, got ${err.name}`)
    assert.strictEqual(err.message, messages.at(-1), 'the error should be the last one from the server')
    assert.strictEqual(err.number, 50000, 'the error should be the one that the connection emitted')
    assert.deepStrictEqual(err.precedingErrors.map(e => e.message), messages.slice(0, -1), 'the errors before it should precede it, each once and in order')
    return true
  }

  for (const method of ['query', 'execute', 'bulk', 'bulk-create']) {
    it(`should reject with the last of two errors from the server (${method})`, async () => {
      await assert.rejects(run(method, requestTo(['first', 'second'])), isLastOf(['first', 'second']))
    })

    it(`should keep each of two errors that have the same message (${method})`, async () => {
      await assert.rejects(run(method, requestTo(['same', 'same'])), isLastOf(['same', 'same']))
    })

    it(`should reject with the one error from the server (${method})`, async () => {
      await assert.rejects(run(method, requestTo(['only'])), isLastOf(['only']))
    })

    it(`should add an error that tedious makes after the errors from the server (${method})`, async () => {
      const timeout = new tds.RequestError('Timeout: Request failed to complete in 15000ms', 'ETIMEOUT')

      await assert.rejects(run(method, requestTo(['first', 'second'], timeout)), err => {
        assert.strictEqual(err.code, 'ETIMEOUT', 'the error should be the one that tedious made')
        assert.strictEqual(err.originalError, timeout, 'the error should be the one that tedious made')
        assert.deepStrictEqual(err.precedingErrors.map(e => e.message), ['first', 'second'], 'the errors from the server should precede it')
        return true
      })
    })

    it(`should emit each of two errors from the server once from a stream, then done (${method})`, async () => {
      const request = requestTo(['first', 'second'])
      request.stream = true
      const emitted = []
      request.on('error', err => emitted.push(err.message))
      const done = new Promise(resolve => request.once('done', resolve))

      run(method, request)
      await within(done, 'the stream should emit done')
      assert.deepStrictEqual(emitted, ['first', 'second'], 'the stream should emit each error from the server once and in order')
    })
  }
})

describe('operations with no connection', () => {
  // no global pool exists in this suite, so these objects have no parent at all
  const cases = [
    ['request.query()', () => new sql.Request().query('select 1'), 'RequestError'],
    ['transaction.begin()', () => new sql.Transaction().begin(), 'TransactionError'],
    ['preparedStatement.prepare()', () => new sql.PreparedStatement().prepare('select 1'), 'PreparedStatementError']
  ]

  for (const [name, run, errorName] of cases) {
    it(`${name} rejects with ENOCONN`, async () => {
      await assert.rejects(run(), { name: errorName, code: 'ENOCONN' },
        `${name} should reject with ${errorName} ENOCONN`)
    })
  }

  it('transaction.begin() with no connection still clears an earlier abort', async () => {
    const tx = new sql.Transaction()
    tx._aborted = true
    tx._abortReason = new Error('old reason')

    await assert.rejects(tx.begin(), { code: 'ENOCONN' })
    await assert.rejects(tx.commit(), { code: 'ENOTBEGUN' },
      'commit() after a failed begin() should report the transaction as not begun')
  })

  it('preparedStatement.prepare() on a transaction with no pool rejects with ECONNCLOSED', async () => {
    // the transaction exists, so this is not ENOCONN, but it can never be connected
    await assert.rejects(new sql.PreparedStatement(new sql.Transaction()).prepare('select 1'),
      { name: 'ConnectionError', code: 'ECONNCLOSED' },
      'prepare() on a transaction with no pool should reject with ConnectionError ECONNCLOSED')
  })

  it('preparedStatement.execute() rejects with ENOCONN', async () => {
    await assert.rejects(() => new sql.PreparedStatement().execute({}),
      { name: 'PreparedStatementError', code: 'ENOCONN' },
      'execute() with no connection should reject with PreparedStatementError ENOCONN')
  })

  it('preparedStatement.execute() calls back with ENOCONN', async () => {
    const err = await new Promise(resolve => new sql.PreparedStatement().execute({}, resolve))
    assert.strictEqual(err && err.code, 'ENOCONN',
      'execute() with no connection should call back with ENOCONN')
  })

  it('preparedStatement.execute() in stream mode emits ENOCONN', async () => {
    const ps = new sql.PreparedStatement()
    ps.stream = true
    const request = ps.execute({})
    const err = await new Promise(resolve => request.on('error', resolve))
    assert.strictEqual(err.code, 'ENOCONN',
      'execute() in stream mode with no connection should emit ENOCONN')
  })

  it('reading config and connected with no pool does not throw', () => {
    const tx = new sql.Transaction()
    const ps = new sql.PreparedStatement()
    assert.doesNotThrow(() => tx.config, 'transaction.config should not throw with no pool')
    assert.doesNotThrow(() => ps.config, 'preparedStatement.config should not throw with no pool')
    assert.strictEqual(ps.connected, false, 'preparedStatement.connected should be false with no pool')
  })
})

describe('requests on a transaction or prepared statement with no pool', () => {
  // the parent exists, so this is not ENOCONN, but it can never be connected
  const bulkTable = () => {
    const table = new sql.Table('#bulk')
    table.columns.add('a', sql.Int)
    table.rows.add(1)
    return table
  }
  const cases = [
    ['transaction.request().query()', () => new sql.Transaction().request().query('select 1')],
    ['a tagged template transaction.request().query``', () => new sql.Transaction().request().query`select ${1}`],
    ['transaction.request().batch()', () => new sql.Transaction().request().batch('select 1')],
    ['transaction.request().execute()', () => new sql.Transaction().request().execute('sp_who')],
    ['transaction.request().bulk()', () => new sql.Transaction().request().bulk(bulkTable())],
    ['a request on a prepared statement', () => new sql.Request(new sql.PreparedStatement()).query('select 1')]
  ]

  for (const [name, run] of cases) {
    it(`${name} rejects with ECONNCLOSED`, async () => {
      await assert.rejects(run, { name: 'ConnectionError', code: 'ECONNCLOSED' },
        `${name} should reject with ConnectionError ECONNCLOSED`)
    })
  }

  it('transaction.request().query() calls back with ECONNCLOSED', async () => {
    const err = await new Promise(resolve => new sql.Transaction().request().query('select 1', resolve))
    assert.strictEqual(err && err.code, 'ECONNCLOSED',
      'query() on a transaction with no pool should call back with ECONNCLOSED')
  })

  it('transaction.request().query() in stream mode emits ECONNCLOSED', async () => {
    const request = new sql.Transaction().request()
    request.stream = true
    const err = await new Promise(resolve => {
      request.on('error', resolve)
      request.query('select 1')
    })
    assert.strictEqual(err.code, 'ECONNCLOSED',
      'query() in stream mode on a transaction with no pool should emit ECONNCLOSED')
  })

  it('toReadableStream() on a transaction request ends with ECONNCLOSED', async () => {
    const request = new sql.Transaction().request()
    const readable = request.toReadableStream()
    const err = await new Promise(resolve => {
      readable.on('error', resolve)
      readable.resume()
      request.query('select 1')
    })
    assert.strictEqual(err.code, 'ECONNCLOSED',
      'a readable stream on a transaction with no pool should end with ECONNCLOSED')
  })
})

describe('operations on a pool that is not connected', () => {
  const cases = [
    ['request.query()', pool => pool.request().query('select 1')],
    ['transaction.begin()', pool => pool.transaction().begin()],
    ['preparedStatement.prepare()', pool => new sql.PreparedStatement(pool).prepare('select 1')]
  ]

  for (const [name, run] of cases) {
    it(`${name} rejects with ECONNCLOSED without a pool error event`, async () => {
      const pool = new ConnectionPool({ server: 'localhost' })
      const poolErrors = []
      pool.on('error', err => poolErrors.push(err))

      await assert.rejects(run(pool), { name: 'ConnectionError', code: 'ECONNCLOSED' },
        `${name} should reject with ConnectionError ECONNCLOSED`)
      assert.deepStrictEqual(poolErrors, [], `there should be no pool error event from ${name}`)
    })
  }
})

describe('global pool', () => {
  const shared = require('../../lib/shared')
  const globalConnection = require('../../lib/global-connection')
  const connectWithoutServer = () => Promise.resolve({})
  let createConnection = connectWithoutServer
  let driverPool

  // the global pool lends plain objects, so it can connect and close without a server
  class StubPool extends BasePool {
    _poolCreate () { return createConnection() }
    _poolValidate () { return true }
    _poolDestroy () { return Promise.resolve() }
  }

  before(() => {
    driverPool = shared.driver.ConnectionPool
    shared.driver.ConnectionPool = StubPool
  })

  after(() => {
    shared.driver.ConnectionPool = driverPool
  })

  afterEach(async () => {
    createConnection = connectWithoutServer
    // a failed test can leave the global pool connecting, and it can only be closed once that has finished
    await new Promise(resolve => setImmediate(resolve))
    await sql.close().catch(() => {})
  })

  it('should connect and close after sql.off() removed the last handler of an event', async () => {
    const handler = () => {}
    sql.on('error', handler)
    sql.off('error', handler)

    const pool = await sql.connect({})
    assert.deepStrictEqual(pool.listeners('error'), [], 'a handler removed with sql.off() should not be added to the global pool')
    await sql.close()
    assert.strictEqual(pool.connected, false, 'sql.close() should close the global pool')
    assert.strictEqual(globalConnection.pool, null, 'sql.close() should clear the global pool')
  })

  it('should keep the global pool when sql.close() is refused while it connects', async () => {
    const connecting = sql.connect({})
    const pool = globalConnection.pool

    await assert.rejects(sql.close(), { name: 'ConnectionError', code: 'ECONNECTING', message: 'Cannot close a pool while it is connecting' },
      'sql.close() should be refused while the global pool connects')
    assert.strictEqual(await connecting, pool)
    assert.strictEqual(globalConnection.pool, pool, 'the pool should still be the global pool after the refused close')
    assert.strictEqual(await sql.connect({}), pool, 'sql.connect() should not create a second global pool')

    await sql.close()
    assert.strictEqual(pool.connected, false, 'sql.close() should close the pool it was refused for earlier')
    assert.strictEqual(globalConnection.pool, null)
  })

  it('should call the sql.close() callback with the refusal and keep the global pool', async () => {
    const connecting = new Promise((resolve, reject) => {
      sql.connect({}, (err, pool) => err ? reject(err) : resolve(pool))
    })
    const pool = globalConnection.pool

    const err = await new Promise(resolve => sql.close(resolve))
    assert.ok(err instanceof sql.ConnectionError, 'sql.close() should call back with a ConnectionError while the global pool connects')
    assert.strictEqual(err.code, 'ECONNECTING')
    assert.strictEqual(err.message, 'Cannot close a pool while it is connecting')
    assert.strictEqual(await connecting, pool)
    assert.strictEqual(globalConnection.pool, pool, 'the pool should still be the global pool after the refused close')
  })

  it('should keep the sql.on() handlers on the global pool when sql.close() is refused', async () => {
    const handler = () => {}
    sql.on('error', handler)
    try {
      const connecting = sql.connect({})
      await assert.rejects(sql.close(), { name: 'ConnectionError', code: 'ECONNECTING', message: 'Cannot close a pool while it is connecting' })
      const pool = await connecting
      assert.deepStrictEqual(pool.listeners('error'), [handler],
        'the refused close should leave the handlers added with sql.on() as they were')
    } finally {
      sql.removeListener('error', handler)
    }
  })

  it('should leave a newer global pool in place when an older pool is closed', async () => {
    const older = await sql.connect({})
    await sql.close()
    const newer = await sql.connect({})
    assert.notStrictEqual(newer, older)

    // the older pool keeps the close it was given while it was the global pool
    await older.close()
    assert.strictEqual(globalConnection.pool, newer, 'closing an older pool should leave the newer global pool in place')
    await sql.close()
    assert.strictEqual(newer.connected, false, 'sql.close() should close the newer global pool')
  })

  describe('when a connect fails', () => {
    let refuse

    const failNextConnect = () => {
      createConnection = () => new Promise((resolve, reject) => { refuse = reject })
    }

    // the pool stops connecting straight away, but only reports the error in a later setImmediate, so anything
    // the test does in the same turn of the event loop happens before the failure is reported
    const refuseConnection = async pool => {
      refuse(new Error('Login failed'))
      for (let i = 0; pool.connecting; i++) {
        assert.ok(i < 100, 'the pool should stop connecting once its connection is refused')
        await null
      }
      // the pool drops its connect callbacks a microtask later, before it can be connected again
      for (let i = 0; i < 10; i++) await null
    }

    for (const callback of [false, true]) {
      it(`should clear the global pool that failed to connect (${callback ? 'callback' : 'promise'} API)`, async () => {
        failNextConnect()
        const failing = callback
          ? new Promise((resolve, reject) => sql.connect({}, err => err ? reject(err) : resolve()))
          : sql.connect({})
        const failed = globalConnection.pool
        await refuseConnection(failed)
        await assert.rejects(failing, { message: 'Login failed' })
        assert.strictEqual(globalConnection.pool, null, 'a pool that failed to connect should not stay the global pool')

        createConnection = connectWithoutServer
        assert.notStrictEqual(await sql.connect({}), failed, 'the next sql.connect() should create a new pool')
      })

      it(`should leave a newer global pool in place when an older one fails to connect (${callback ? 'callback' : 'promise'} API)`, async () => {
        failNextConnect()
        const failing = callback
          ? new Promise((resolve, reject) => sql.connect({}, err => err ? reject(err) : resolve()))
          : sql.connect({})
        const older = globalConnection.pool
        await refuseConnection(older)

        // before the failure is reported, the global pool can be closed and replaced
        createConnection = connectWithoutServer
        const closing = sql.close()
        const connecting = sql.connect({})
        const newer = globalConnection.pool
        assert.notStrictEqual(newer, older)

        await assert.rejects(failing, { message: 'Login failed' })
        await closing
        assert.strictEqual(await connecting, newer)
        assert.strictEqual(globalConnection.pool, newer, 'the older pool failing to connect should leave the newer global pool in place')
      })
    }

    for (const connected of [false, true]) {
      it(`should keep the global pool when it ${connected ? 'has connected' : 'is connecting'} again as its earlier failure is reported`, async () => {
        failNextConnect()
        const failing = sql.connect({})
        const pool = globalConnection.pool
        await refuseConnection(pool)

        // before the failure is reported, sql.connect() can connect the same pool again
        let accept
        createConnection = connected ? connectWithoutServer : () => new Promise(resolve => { accept = resolve })
        const connecting = sql.connect({})
        assert.strictEqual(globalConnection.pool, pool)

        await assert.rejects(failing, { message: 'Login failed' })
        assert.strictEqual(connected ? pool.connected : pool.connecting, true,
          `the pool should ${connected ? 'have connected' : 'still be connecting'} again when the earlier failure is reported`)
        assert.strictEqual(globalConnection.pool, pool, 'the earlier failure should leave the pool that is connecting again global')
        if (accept) accept({})
        assert.strictEqual(await connecting, pool)
        assert.strictEqual(globalConnection.pool, pool)
      })
    }
  })

  it('should create a new global pool when sql.connect() is called while sql.close() waits', async () => {
    const older = await sql.connect({})
    // the tarn pool that lends the connection, which gets it back even if a regression replaces it
    const lender = older.pool
    const connection = await older.acquire({})
    // the close waits for the borrowed connection
    const closing = sql.close()
    let newer
    try {
      newer = await within(sql.connect({}), 'sql.connect() during sql.close() should settle')
      assert.notStrictEqual(newer, older, 'sql.connect() should not give the pool that closes')
      assert.strictEqual(newer.connected, true, 'the new pool should be connected')
      assert.strictEqual(globalConnection.pool, newer, 'the new pool should be the global pool')
    } finally {
      lender.release(connection)
    }
    await within(closing, 'the close should finish once the connection is back')
    assert.strictEqual(older.connected, false, 'the close should close the older pool')
    assert.strictEqual(globalConnection.pool, newer, 'the finished close should leave the new global pool in place')
  })
})

describe('parameter name validation', () => {
  // Names verified to produce working SQL against SQL Server. The library prepends '@',
  // so the name itself sits in an identifier's subsequent position, where T-SQL also
  // permits digits and '$'.
  const accepted = [
    'param1', 'input_parameter', '_leadingUnderscore', 'MixedCase123', 'p1_0',
    '0', '1', '1leadingDigit', '2fa_code', '$x', '$', 'a$b',
    '@leadingAt', '#leadingHash', 'naïve', 'náme', 'नाम', '用户', 'aⅨ',
    // characters SQL Server accepts inside an identifier: fullwidth underscore and
    // katakana middle dots, zero-width joiners, and connector punctuation
    'a\uFF3Fb', 'a\u30FBb', 'a\uFF65b', 'a\u200Cb', 'a\u200Db', 'a\u203Fb', 'a\u2040b'
  ]

  // Names containing a character that terminates or escapes the identifier. These are the
  // names that use tab as a T-SQL whitespace substitute, which the old denylist missed.
  const rejected = [
    'has space', "has'quote", 'has--comment', 'has/*comment', 'has*/comment',
    'has\ttab', 'has\nnewline', 'has\rreturn', 'has;semicolon', 'has=equals',
    'has[bracket', 'has]bracket', 'has(paren', 'has.dot', 'has-dash',
    'a=1;drop\ttable\tdbo.canary;declare\t@q\tint;select\t@q',
    'x\tint;create\ttable\tdbo.pwned(x\tint);select\t@x'
  ]

  it('request should accept names that produce working SQL', () => {
    for (const name of accepted) {
      const request = new sql.Request()
      request.input(name, sql.Int, 1)
      assert.strictEqual(request.parameters[name].name, name, `input() should accept '${name}'`)
      request.output(`out_${name}`, sql.Int)
    }
  })

  it('request should reject names that escape the identifier', () => {
    for (const name of rejected) {
      assert.throws(() => new sql.Request().input(name, sql.Int, 1),
        err => err.code === 'EINJECT', `input() should reject ${JSON.stringify(name)}`)
      assert.throws(() => new sql.Request().output(name, sql.Int),
        err => err.code === 'EINJECT', `output() should reject ${JSON.stringify(name)}`)
    }
  })

  it('prepared statement should accept names that produce working SQL', () => {
    for (const name of accepted) {
      const ps = new sql.PreparedStatement()
      ps.input(name, sql.Int)
      assert.strictEqual(ps.parameters[name].name, name, `input() should accept '${name}'`)
      ps.output(`out_${name}`, sql.Int)
    }
  })

  it('prepared statement should reject names that escape the identifier', () => {
    for (const name of rejected) {
      assert.throws(() => new sql.PreparedStatement().input(name, sql.Int),
        err => err.code === 'EINJECT', `input() should reject ${JSON.stringify(name)}`)
      assert.throws(() => new sql.PreparedStatement().output(name, sql.Int),
        err => err.code === 'EINJECT', `output() should reject ${JSON.stringify(name)}`)
    }
  })

  it('request should reject a non-primitive name whose toString can change', () => {
    let calls = 0
    const twoFaced = { toString () { return ++calls === 1 ? 'safe' : 'x];drop table dbo.t--' } }
    assert.throws(() => new sql.Request().input(twoFaced, sql.Int, 1),
      err => err.code === 'EINJECT', 'input() should reject a non-primitive name')
  })

  it('request should keep parameter values unrestricted', () => {
    const request = new sql.Request()
    request.input('safe', sql.VarChar, "x'; drop table dbo.canary--")
    assert.strictEqual(request.parameters.safe.value, "x'; drop table dbo.canary--",
      'values should not be validated as identifiers')
  })
})

describe('column name validation', () => {
  const hostile = 'a] int); create table dbo.pwned (z int); --'

  it('declare should reject a column name that closes the quoted identifier', () => {
    const table = new sql.Table('dbo.MyTable')
    table.columns.push({ name: hostile, type: sql.Int().type, nullable: true })
    assert.throws(() => table.declare(), /Invalid column name/,
      'declare() should reject a name pushed directly onto the columns array')
  })

  it('declare should reject a column name mutated after it was added', () => {
    const table = new sql.Table('dbo.MyTable')
    table.columns.add('a', sql.Int, { nullable: true })
    table.columns[0].name = hostile
    assert.throws(() => table.declare(), /Invalid column name/,
      'declare() should re-check the name at the point it builds SQL')
  })

  it('declare should accept a doubled bracket, which is the escaped form', () => {
    const table = new sql.Table('dbo.MyTable')
    table.columns.add('a]]b', sql.Int, { nullable: true })
    assert.strictEqual(table.declare(), 'create table [dbo].[MyTable] ([a]]b] int null)',
      'declare() should emit an escaped bracket unchanged')
  })

  it('declare should accept ordinary names including spaces', () => {
    const table = new sql.Table('dbo.MyTable')
    table.columns.add('normal', sql.Int, { nullable: true })
    table.columns.add('with space', sql.Int, { nullable: true })
    assert.strictEqual(table.declare(),
      'create table [dbo].[MyTable] ([normal] int null, [with space] int null)',
      'declare() should emit ordinary names as quoted identifiers')
  })

  it('fromRecordset should accept server-supplied names containing a bracket', () => {
    const recordset = []
    recordset.columns = { 'wei]rd': { type: sql.Int, nullable: true } }
    assert.doesNotThrow(() => sql.Table.fromRecordset(recordset, 'dbo.T'),
      'toTable() should not reject names the server produced, since TVPs never emit them as SQL')
  })
})

describe('table path validation', () => {
  // `create table` takes the table's path as it is, so a path changed after the table was built
  // must still be a name the server reads as one identifier. None of these runs anything on its
  // own: each only fails to compile.
  const unsafe = ['[t];x', 'dbo.t x', '[t] (', '[a]b]', 'db.dbo.', '']

  const declared = (path, name) => {
    const table = new sql.Table('dbo.t')
    table.columns.add('a', sql.Int, { nullable: true })
    if (path !== undefined) table.path = path
    if (name !== undefined) table.name = name
    return table
  }

  it('declare should reject a path that is not a qualified name', () => {
    for (const path of unsafe) {
      assert.throws(() => declared(path).declare(), err => err.code === 'EINJECT' && /Invalid table name/.test(err.message),
        `declare() should reject the path ${JSON.stringify(path)}`)
    }
  })

  it('declare should write the path the table was built with unchanged', () => {
    for (const name of ['t', 'dbo.t', 'db.dbo.[x y]', '#tmp', '[#t m p]', '"q".dbo.t', '[a.b].c', "[O''Brien]", '[dash--dash]', '[ünï]']) {
      const table = new sql.Table(name)
      table.columns.add('a', sql.Int, { nullable: true })
      assert.strictEqual(table.declare(), `create table ${table.path} ([a] int null)`, `declare() should write the path of ${JSON.stringify(name)} as it was built`)
    }
  })

  it('declare should accept a path set by hand that is a qualified name', () => {
    for (const path of ['dbo.t', '[db].[dbo].[t]', '"q".dbo.t', '[a]]b]', '[db]..[t]', '#tmp']) {
      assert.strictEqual(declared(path).declare(), `create table ${path} ([a] int null)`, `declare() should write the path ${JSON.stringify(path)} as it was set`)
    }
  })

  it('declare should write the path it read, so a second read cannot differ', () => {
    const table = declared()
    let reads = 0
    Object.defineProperty(table, 'path', { get () { return ++reads === 1 ? '[dbo].[t]' : '[t];x' } })
    assert.strictEqual(table.declare(), 'create table [dbo].[t] ([a] int null)', 'declare() should write the path it checked')
  })

  it('declare should reject a table name with a single ] when it names the primary key constraint', () => {
    const table = declared(undefined, 'a] x')
    table.columns.length = 0
    table.columns.add('a', sql.Int, { primary: true })
    table.columns.add('b', sql.Int, { primary: true })
    assert.throws(() => table.declare(), err => err.code === 'EINJECT' && /Invalid table name/.test(err.message),
      'declare() should reject a constraint name that the ] would end')
  })

  it('declare should check the constraint name of a temporary table as it is written, without its #', () => {
    for (const temporary of [true, false]) {
      const table = declared(undefined, ']]a b')
      table.temporary = temporary
      table.columns.length = 0
      table.columns.add('a', sql.Int, { primary: true })
      table.columns.add('b', sql.Int, { primary: true })
      if (temporary) {
        assert.throws(() => table.declare(), err => err.code === 'EINJECT',
          'declare() should reject a name whose first character it drops, leaving a single ]')
      } else {
        assert.match(table.declare(), /constraint \[PK_\]\]a b\] primary key/, 'declare() should keep a doubled ] in the constraint name')
      }
    }
  })

  it('declare should accept a path set by hand with any character a parameter name may hold', () => {
    for (const path of ['a・b', 'a･b', 'a\u200Cb', 'a\u200Db']) {
      assert.strictEqual(declared(path).declare(), `create table ${path} ([a] int null)`, `declare() should write the path ${JSON.stringify(path)} as it was set`)
    }
  })

  it('declare should accept a table name with a doubled ] in the primary key constraint', () => {
    const table = declared('[a]]b]', 'a]]b')
    table.columns.length = 0
    table.columns.add('a', sql.Int, { primary: true })
    table.columns.add('b', sql.Int, { primary: true })
    assert.strictEqual(table.declare(), 'create table [a]]b] ([a] int, [b] int, constraint [PK_a]]b] primary key ([a], [b]))',
      'declare() should write an escaped bracket in the constraint name unchanged')
  })
})

describe('table-valued parameter type name validation', () => {
  it('should accept type names that produce working SQL', () => {
    for (const name of ['MSSQLTestType', 'AI.UDT_StringArray', 'dbo.T1', '用户型',
      '[My Type]', 'dbo.[FR Space Type]', '[dbo].[FR Space Type]', '[a]]b]', 'dbo."My Type"']) {
      assert.strictEqual(declare(sql.TVP(name).type, sql.TVP(name)), `${name} readonly`,
        `TVP() should accept '${name}'`)
    }
  })

  it('should accept a type name the tedious driver takes from the value instead', () => {
    assert.doesNotThrow(() => declare(sql.TVP().type, sql.TVP()),
      'a missing type name should be left to the driver')
  })

  it('should accept a qualified name with an omitted part', () => {
    assert.strictEqual(declare(sql.TVP('mydb..MyType').type, sql.TVP('mydb..MyType')), 'mydb..MyType readonly',
      'an omitted schema should be accepted in a type name too')
    assert.throws(() => declare(sql.TVP('.MyType').type, sql.TVP('.MyType')), err => err.code === 'EINJECT',
      'a leading empty part should still be rejected')
  })

  it('should trim padding rather than refuse it', () => {
    assert.strictEqual(declare(sql.TVP('  dbo.T1  ').type, sql.TVP('  dbo.T1  ')), 'dbo.T1 readonly',
      'a padded type name should be trimmed')
  })

  it('should reject a type name that escapes the declaration, wherever it was set', () => {
    const payload = 'int; create table dbo.pwned (a int); --'
    // through the factory
    assert.throws(() => declare(sql.TVP(payload).type, sql.TVP(payload)),
      err => err.code === 'EINJECT', 'a hostile name given to TVP() should be rejected')
    // set on the descriptor afterwards, which does not go through the factory
    const descriptor = sql.TVP('dbo.Legit')
    descriptor.tvpType = payload
    assert.throws(() => declare(descriptor.type, descriptor),
      err => err.code === 'EINJECT', 'a name changed after construction should be rejected')
    // a descriptor built by hand, which never touches the factory at all
    assert.throws(() => declare(sql.TVP, { tvpType: payload }),
      err => err.code === 'EINJECT', 'a hand-built descriptor should be rejected')
  })
})

describe('type size validation', () => {
  it('should emit accepted sizes unchanged', () => {
    assert.strictEqual(declare(sql.VarChar, { length: 'max' }), 'varchar (max)', "'max' should pass through")
    assert.strictEqual(declare(sql.VarChar, { length: null }), 'varchar (MAX)', 'a missing length should become MAX')
    assert.strictEqual(declare(sql.VarChar, { length: 50 }), 'varchar (50)', 'a number should be emitted as given')
    assert.strictEqual(declare(sql.VarChar, { length: 9000 }), 'varchar (MAX)', 'an oversized length should become MAX')
    assert.strictEqual(declare(sql.VarChar, { length: Infinity }), 'varchar (MAX)', 'Infinity should ask for the maximum')
    assert.strictEqual(declare(sql.Decimal, { precision: 10, scale: 2 }), 'decimal (10, 2)', 'precision and scale should be emitted as given')
    assert.strictEqual(declare(sql.DateTime2, { scale: 3 }), 'datetime2 (3)', 'scale should be emitted as given')
  })

  it('should accept the values a caller can reasonably supply', () => {
    assert.strictEqual(declare(sql.VarChar, { length: '50 ' }), 'varchar (50)', 'padding should be trimmed')
    assert.strictEqual(declare(sql.VarChar, { length: ' 50' }), 'varchar (50)', 'padding should be trimmed')
    assert.strictEqual(declare(sql.VarChar, { length: 50n }), 'varchar (50)', 'a bigint should be accepted')
    // eslint-disable-next-line no-new-wrappers
    assert.strictEqual(declare(sql.VarChar, { length: new String('max') }), 'varchar (max)', 'a boxed string should be accepted')
    assert.strictEqual(declare(sql.NVarChar, { length: 'random' }), 'nvarchar (random)', 'a word the server will reject should still reach it')
  })

  it('should not require options for a type that takes no size', () => {
    assert.strictEqual(declare(sql.Int), 'int', 'a type with no size should declare without options')
    assert.strictEqual(declare(sql.Bit), 'bit', 'a type with no size should declare without options')
  })

  it('should reject sizes that escape the declaration', () => {
    const payload = '8000); create table dbo.pwned (a int); --'
    assert.throws(() => declare(sql.VarChar, { length: payload }), err => err.code === 'EINJECT',
      'a length that is not a number should be rejected')
    assert.throws(() => declare(sql.Decimal, { precision: payload, scale: 0 }), err => err.code === 'EINJECT',
      'a precision that is not a number should be rejected')
    assert.throws(() => declare(sql.DateTime2, { scale: payload }), err => err.code === 'EINJECT',
      'a scale that is not a number should be rejected')
  })

  it('should emit the value it checked, so a second read cannot differ', () => {
    let reads = 0
    const twoFaced = { toString () { return ++reads === 1 ? '50' : '8000); drop table dbo.t --' } }
    assert.strictEqual(declare(sql.VarChar, { length: twoFaced }), 'varchar (50)',
      'the checked value should be the one emitted')
  })

  it('should reject identifiers with a typed error', () => {
    assert.throws(() => declare(sql.VarChar, { length: 'a b' }), err => err instanceof sql.MSSQLError,
      'the rejection should be a library error, not a bare Error')
  })
})

describe('type declaration validation', () => {
  // A type that is not one of sql.TYPES writes its own declaration into the SQL that declares a
  // parameter or creates a table. None of these runs anything on its own: each only fails to
  // compile.
  const unsafe = ['int;x', 'int )', 'int x y', 'int--', '', 'int(5);x', 'int(5) x', 'nvarchar(50))', 'int(x)', 'int(5, 2, 1)']

  it('should write the declaration of every type in sql.TYPES as before', () => {
    for (const key of Object.keys(sql.TYPES)) {
      const type = sql.TYPES[key]
      assert.ok(declare(type, { tvpType: 'dbo.T' }).startsWith(key === 'TVP' ? 'dbo.T' : type.declaration), `sql.${key} should be declared as before`)
    }
  })

  it('should reject a type of its own whose declaration is not a type name', () => {
    for (const declaration of unsafe) {
      assert.throws(() => declare({ declaration }, {}), err => err.code === 'EINJECT' && /Invalid type declaration/.test(err.message),
        `the declaration ${JSON.stringify(declaration)} should be rejected`)
    }
  })

  it('should write the declaration of a type of its own that is a type name', () => {
    for (const declaration of ['int', 'dbo.MyType', '[my type]', 'nvarchar(50)', 'decimal(10, 2)', 'varchar (max)', 'VARCHAR(MAX)']) {
      assert.strictEqual(declare({ declaration }, {}), declaration, `the declaration ${JSON.stringify(declaration)} should be written as it is`)
    }
  })

  it('should write the declaration it read, so a second read cannot differ', () => {
    let reads = 0
    const type = { get declaration () { return ++reads === 1 ? 'int' : 'int;x' } }
    assert.strictEqual(declare(type, {}), 'int', 'the declaration written should be the one checked')
  })

  it('declare should reject a column whose type of its own has a declaration that is not a type name', () => {
    const table = new sql.Table('dbo.t')
    table.columns.add('a', sql.Int, { nullable: true })
    table.columns[0].type = { declaration: 'int;x' }
    assert.throws(() => table.declare(), err => err.code === 'EINJECT', 'declare() should reject the column type')
  })
})

describe('procedure name validation', () => {
  it('should accept the names a caller can reasonably supply', () => {
    assert.strictEqual(assertSafeProcedureName('sp_help'), 'sp_help', 'a bare name should be accepted')
    assert.strictEqual(assertSafeProcedureName('dbo.__test2'), 'dbo.__test2', 'a schema-qualified name should be accepted')
    assert.strictEqual(assertSafeProcedureName('[dbo].[__test2]'), '[dbo].[__test2]', 'a bracket-quoted name should be accepted')
    assert.strictEqual(assertSafeProcedureName('"dbo"."p"'), '"dbo"."p"', 'a double-quoted name should be accepted')
    assert.strictEqual(assertSafeProcedureName('db.dbo.p'), 'db.dbo.p', 'a database-qualified name should be accepted')
    assert.strictEqual(assertSafeProcedureName('#temp_proc'), '#temp_proc', 'a temporary procedure name should be accepted')
    assert.strictEqual(assertSafeProcedureName('[dbo].[my proc]'), '[dbo].[my proc]', 'a quoted name containing a space should be accepted')
    assert.strictEqual(assertSafeProcedureName(' dbo.p '), 'dbo.p', 'padding should be trimmed')
    assert.strictEqual(assertSafeProcedureName('srv.db.dbo.p'), 'srv.db.dbo.p', 'a four-part name should be accepted')
    assert.strictEqual(assertSafeProcedureName('master..sp_who'), 'master..sp_who', 'an omitted schema should be accepted')
    assert.strictEqual(assertSafeProcedureName('srv.db..proc'), 'srv.db..proc', 'an omitted intermediate part should be accepted')
    assert.strictEqual(assertSafeProcedureName('[db]..[proc]'), '[db]..[proc]', 'an omitted part between quoted parts should be accepted')
  })

  it('should emit the value it checked, so a second read cannot differ', () => {
    let reads = 0
    const name = { toString () { reads += 1; return reads <= 1 ? 'dbo.p' : 'dbo.p; drop table t --' } }
    assert.strictEqual(assertSafeProcedureName(name), 'dbo.p', 'the checked value should be the one returned')
  })

  it('should reject names that escape the exec', () => {
    for (const payload of [
      'dbo.p; create table dbo.pwned (a int); --',
      'dbo.p) ; select 1',
      'dbo.p --',
      'dbo p',
      'dbo.p\tselect 1',
      '.proc',
      'db..',
      '.',
      ''
    ]) {
      assert.throws(() => assertSafeProcedureName(payload), err => err.code === 'EINJECT',
        `${JSON.stringify(payload)} should be rejected`)
    }
  })
})

describe('msnodesqlv8 query events', () => {
  const Module = require('node:module')
  const { EventEmitter } = require('node:events')
  const RequestError = require('../../lib/error/request-error')

  // msnodesqlv8 is a native module that only the Windows CI jobs install. The request only
  // reaches into it for TVPs and for the type of a null binary value, so a stand-in gives that
  // type as msnodesqlv8 does, and each test plays the events a version of it emits on the query
  // it is given.
  const STUB = 'msnodesqlv8-stub'
  const SQL_VARBINARY = -3
  const driver = {
    VarBinary: value => ({ sql_type: SQL_VARBINARY, value, precision: 0, scale: 0 })
  }
  // the version of msnodesqlv8 the request is told it runs on
  const STUB_PACKAGE = 'msnodesqlv8-stub-package'
  const driverPackage = { version: '5.6.0' }
  const REQUEST = require.resolve('../../lib/msnodesqlv8/request')
  let resolveFilename
  let Request

  before(() => {
    resolveFilename = Module._resolveFilename
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'msnodesqlv8') return STUB
      if (request === 'msnodesqlv8/package.json') return STUB_PACKAGE
      return resolveFilename.call(this, request, ...rest)
    }
    require.cache[STUB] = { id: STUB, filename: STUB, loaded: true, exports: driver }
    require.cache[STUB_PACKAGE] = { id: STUB_PACKAGE, filename: STUB_PACKAGE, loaded: true, exports: driverPackage }
    Request = require(REQUEST)
  })

  after(() => {
    Module._resolveFilename = resolveFilename
    delete require.cache[STUB]
    delete require.cache[STUB_PACKAGE]
    delete require.cache[REQUEST]
  })

  afterEach(() => {
    driverPackage.version = '5.6.0'
    require.cache[STUB_PACKAGE] = { id: STUB_PACKAGE, filename: STUB_PACKAGE, loaded: true, exports: driverPackage }
  })

  const odbcError = (message, code, sqlstate) => Object.assign(new Error(message), { code, sqlstate })
  const PRIMARY_KEY = () => odbcError('Violation of PRIMARY KEY constraint \'PK_t\'.', 2627, '23000')
  const TERMINATED = () => odbcError('The statement has been terminated.', 3621, '01000')
  const CANCELED = () => odbcError('[msnodesql] Operation canceled', 0, 'HY008')
  const REFUSED = () => new Error('Error: [msnodesql] cancel only supported for statements where polling is enabled.')
  const tick = () => new Promise(resolve => setImmediate(resolve))

  // the request's pool, its connection and the query that connection runs; `play` is given
  // the query once it is running and emits on it what msnodesqlv8 would
  const setup = (play, query = {}) => {
    const notify = Object.assign(new EventEmitter(), {
      isPaused: () => false,
      cancelQuery () {}
    }, query)
    // msnodesqlv8 does not emit an error that nothing listens for
    notify.fail = (err, more) => {
      if (notify.listenerCount('error') > 0) notify.emit('error', err, more)
    }
    const connection = {
      queryRaw () {
        setImmediate(play, notify)
        return notify
      }
    }
    const pool = {
      connected: true,
      config: {},
      released: 0,
      acquire (request, callback) { callback(null, connection, { requestTimeout: 15000 }) },
      release () { this.released++ }
    }
    return { request: new Request(pool), notify, pool, connection }
  }

  const result = (meta, value) => notify => {
    notify.emit('meta', [{ name: meta, sqlType: 'int', size: 4, nullable: false }])
    notify.emit('row', 0)
    notify.emit('column', 0, value, false)
  }

  // a pool that lends `connection` through the pool's own acquire(), and counts the times it
  // gets it back
  const lend = connection => {
    const pool = new BasePool({})
    pool._connected = true
    pool.released = 0
    pool._acquire = () => Promise.resolve(connection)
    pool.release = () => {
      pool.released++
      return pool
    }
    return pool
  }

  const bulkTable = (create = false) => {
    const table = new sql.Table('t')
    table.create = create
    table.columns.add('a', sql.Int)
    table.rows.add(1)
    return table
  }

  describe('output parameters', () => {
    const intColumn = name => ({ name, sqlType: 'int', size: 4, nullable: true })
    // each result is its column names and the values of its one row
    const COMMAND = [['n', 'n'], [2, 3]]
    // the SELECT the request adds for the output parameters `total` and `other`
    const OUTPUT = [['___return___', 'total', 'other'], [1, 5, null]]

    const send = (notify, [names, values]) => {
      notify.emit('meta', names.map(intColumn))
      notify.emit('row', 0)
      values.forEach((value, index) => notify.emit('column', index, value, false))
    }

    // a request with the output parameters `total` and `other`, whose query gives `results`
    const outputRequest = (...results) => {
      const parts = setup(notify => {
        for (const result of results) send(notify, result)
        notify.emit('done')
      })
      parts.request.output('total', sql.Int).output('other', sql.Int)
      return parts
    }

    const streamed = (request, method, command) => new Promise(resolve => {
      const events = { recordsets: [], rows: [], errors: [] }
      request.stream = true
      request.on('recordset', columns => events.recordsets.push(Object.values(columns).map(column => column.name)))
      request.on('row', row => events.rows.push(row))
      request.on('error', err => events.errors.push(err.message))
      request.on('done', result => resolve(Object.assign(events, { output: result.output })))
      request[method](command)
    })

    it('should select the output parameters after the command, behind the ___return___ marker', async () => {
      const { request, connection } = outputRequest(OUTPUT)
      const sent = []
      const { queryRaw } = connection
      connection.queryRaw = function (options, ...rest) {
        sent.push(options.query_str)
        return queryRaw.call(this, options, ...rest)
      }
      await request.query('set @total = 5')
      assert.ok(sent[0].endsWith(";set @total = 5\n;select 1 as '___return___',@total as 'total',@other as 'other';"),
        `the output parameters should be selected by name after the marker, got ${sent[0]}`)
    })

    for (const method of ['query', 'batch']) {
      it(`should select the output parameters on a new line, so that a comment at the end of the command given to ${method}() does not hide them`, async () => {
        const { request, connection } = outputRequest(OUTPUT)
        request.input('in', sql.Int, 4)
        const sent = []
        const { queryRaw } = connection
        connection.queryRaw = function (options, params, ...rest) {
          sent.push([options.query_str, params])
          return queryRaw.call(this, options, params, ...rest)
        }
        const result = await request[method]('set @total = @in + 1 -- note')
        assert.deepStrictEqual(sent, [[
          "declare @total int,@other int,@in int;set @in=?;set @total = @in + 1 -- note\n;select 1 as '___return___',@total as 'total',@other as 'other';",
          [4]
        ]], 'the command should follow the declarations, and a new line should end it before the SELECT of the output parameters')
        assert.deepStrictEqual(result.output, { total: 5, other: null }, 'the output parameters should be reported')
      })
    }

    for (const method of ['query', 'batch']) {
      it(`should return the output parameters of ${method}() by name in array row mode`, async () => {
        const { request } = outputRequest(COMMAND, OUTPUT)
        request.arrayRowMode = true
        const result = await request[method]('select 2 as n, 3 as n; set @total = 5')
        assert.deepStrictEqual(result.recordsets, [[[2, 3]]], 'the rows of the command should be arrays, and the output parameters should not be a result')
        assert.deepStrictEqual(result.output, { total: 5, other: null }, 'the output parameters should be keyed by name')
        if (method === 'query') {
          assert.deepStrictEqual(result.columns.map(columns => columns.map(column => column.name)), [['n', 'n']],
            'the columns should be those of the results of the command only')
        }
      })

      for (const arrayRowMode of [false, true]) {
        it(`should not stream the output parameters of ${method}()${arrayRowMode ? ' in array row mode' : ''}, and should report them when done`, async () => {
          const { request } = outputRequest(COMMAND, OUTPUT)
          request.arrayRowMode = arrayRowMode
          const events = await streamed(request, method, 'select 2 as n, 3 as n; set @total = 5')
          assert.deepStrictEqual(events.recordsets, [arrayRowMode ? ['n', 'n'] : ['n']], 'only the result of the command should be streamed')
          assert.deepStrictEqual(events.rows, [arrayRowMode ? [2, 3] : { n: [2, 3] }], 'only the row of the command should be streamed')
          assert.deepStrictEqual(events.output, { total: 5, other: null }, 'the output parameters should be reported when done')
        })
      }
    }

    for (const stream of [false, true]) {
      it(`should return an output parameter named with a number${stream ? ' from a stream' : ''} in array row mode`, async () => {
        const { request } = setup(notify => {
          send(notify, [['___return___', '0'], [1, 5]])
          notify.emit('done')
        })
        request.arrayRowMode = true
        request.output(0, sql.Int)
        const output = stream
          ? (await streamed(request, 'query', 'set @0 = 5')).output
          : (await request.query('set @0 = 5')).output
        assert.deepStrictEqual(output, { 0: 5 }, 'the output parameter should be keyed by its name')
      })
    }

    it('should keep a result that only looks like the output parameters a result of the command', async () => {
      const { request } = outputRequest([['___return___', 'n'], [2, 3]], [['___return___', 'other', 'total'], [1, 8, 9]], OUTPUT)
      request.arrayRowMode = true
      const result = await request.batch('select 2 as [___return___], 3 as n; select 1 as [___return___], 8 as other, 9 as total; set @total = 5')
      assert.deepStrictEqual(result.recordsets, [[[2, 3]], [[1, 8, 9]]], 'the rows of the command should stay arrays')
      assert.deepStrictEqual(result.output, { total: 5, other: null }, 'the output parameters should come from their own row')
    })

    for (const method of ['query', 'batch']) {
      for (const arrayRowMode of [false, true]) {
        it(`should keep the last result of ${method}() when the command ends before the output parameters are selected${arrayRowMode ? ', in array row mode' : ''}`, async () => {
          const { request } = outputRequest([['a'], [7]])
          request.arrayRowMode = arrayRowMode
          const result = await request[method]('select 7 as a; set @total = 5; return')
          assert.deepStrictEqual(result.recordsets, [[arrayRowMode ? [7] : { a: 7 }]], 'the last result of the command should be kept')
          assert.deepStrictEqual(result.output, {}, 'no output parameters should be reported, as they were not selected')
        })

        it(`should stream a result of ${method}() that has a ___return___ column${arrayRowMode ? ', in array row mode' : ''}`, async () => {
          const { request } = outputRequest([['___return___', 'n'], [2, 3]], OUTPUT)
          request.arrayRowMode = arrayRowMode
          const events = await streamed(request, method, 'select 2 as [___return___], 3 as n; set @total = 5')
          assert.deepStrictEqual(events.recordsets, [['___return___', 'n']], 'the result of the command should be streamed')
          assert.deepStrictEqual(events.rows, [arrayRowMode ? [2, 3] : { ___return___: 2, n: 3 }], 'the row of the command should be streamed')
          assert.deepStrictEqual(events.output, { total: 5, other: null }, 'the output parameters should be reported when done')
        })
      }
    }

    it('should keep a result of the command with the same columns as the output parameters when it is not the last', async () => {
      const { request } = outputRequest([['___return___', 'total', 'other'], [1, 8, 9]], OUTPUT)
      const result = await request.query('select 1 as [___return___], 8 as total, 9 as other; set @total = 5')
      assert.deepStrictEqual(result.recordsets, [[{ ___return___: 1, total: 8, other: 9 }]], 'the result of the command should be kept')
      assert.deepStrictEqual(result.output, { total: 5, other: null }, 'the output parameters should come from the last result')
    })

    it('should report no output parameters from a stream when a value handler throws on their row', async () => {
      sql.valueHandler.set(sql.TYPES.Int, value => {
        if (value === 5) throw new Error('thrown by the value handler')
        return value
      })
      try {
        const { request } = outputRequest(COMMAND, OUTPUT)
        const events = await streamed(request, 'query', 'select 2 as n, 3 as n; set @total = 5')
        assert.strictEqual(events.errors.length, 1, 'the value handler\'s error should be streamed')
        assert.deepStrictEqual(events.output, {}, 'no output parameters should be reported from a row that was not built')
      } finally {
        sql.valueHandler.clear()
      }
    })

    it('should not take the output parameters of a stream from a result of the command', async () => {
      const { request } = setup(notify => {
        send(notify, [['___return___', 'total'], [1, 7]])
        notify.fail(PRIMARY_KEY(), false)
        notify.emit('free')
      })
      request.output('total', sql.Int).output('other', sql.Int)
      const events = await streamed(request, 'batch', 'select 1 as [___return___], 7 as total; insert into t values (1); set @total = 5')
      assert.deepStrictEqual(events.errors, [PRIMARY_KEY().message], 'the error that ended the batch should be streamed')
      assert.deepStrictEqual(events.output, {}, 'no output parameters should be reported from a batch that ended before it selected them')
    })
  })

  it('should reject when an error ends the batch', async () => {
    const { request, pool } = setup(notify => {
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('done')
    })
    await assert.rejects(request.query('insert into t values (1)'), err => {
      assert.ok(err instanceof RequestError, 'the error should be a RequestError')
      assert.strictEqual(err.number, 2627, 'the error should be the one that ended the batch')
      assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
      return true
    })
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 >= 5.6
  it('should reject when an error does not end the batch', async () => {
    const { request, pool } = setup(notify => {
      notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
      result('a', 1)(notify)
      notify.emit('done')
    })
    await assert.rejects(request.query('raiserror(N\'Something went wrong\', 16, 1); select 1 as a'), err => {
      assert.strictEqual(err.message, 'Something went wrong', 'the error should be the one the batch reported')
      assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
      return true
    })
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 >= 5.6
  it('should keep the errors that came before the last one in a batch that carries on', async () => {
    const { request } = setup(notify => {
      notify.fail(odbcError('first', 50000, '42000'), true)
      result('a', 1)(notify)
      notify.fail(odbcError('second', 50000, '42000'), true)
      result('b', 2)(notify)
      notify.fail(odbcError('third', 50000, '42000'), true)
      result('c', 3)(notify)
      notify.emit('done')
    })
    await assert.rejects(request.query('select 1'), err => {
      assert.strictEqual(err.message, 'third', 'the error should be the last one reported')
      assert.deepStrictEqual(err.precedingErrors.map(e => e.message), ['first', 'second'], 'the earlier errors should precede it')
      return true
    })
  })

  // msnodesqlv8 >= 5.6, which carries on to the select of the return value
  it('should reject an execute of a procedure that cannot be found', async () => {
    const { request, pool } = setup(notify => {
      notify.fail(odbcError('Could not find stored procedure \'missing\'.', 2812, '42000'), true)
      result('___return___', 0)(notify)
      notify.emit('done')
    })
    await assert.rejects(request.execute('missing'), err => {
      assert.strictEqual(err.number, 2812, 'the error should be the missing procedure')
      return true
    })
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should stream an error that does not end the batch, then complete', async () => {
    const { request } = setup(notify => {
      notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
      result('a', 1)(notify)
      notify.emit('done')
    })
    request.stream = true
    const errors = []
    const rows = []
    request.on('error', err => errors.push(err))
    request.on('row', row => rows.push(row))
    await new Promise(resolve => {
      request.on('done', resolve)
      request.query('select 1')
    })
    assert.deepStrictEqual(errors.map(e => e.message), ['Something went wrong'], 'the error should be streamed once')
    assert.deepStrictEqual(rows, [{ a: 1 }], 'the rows after the error should still be streamed')
  })

  // msnodesqlv8 >= 5.6 emits a failed statement's info messages ahead of its error
  it('should reject with the error a statement was terminated by when it follows the message', async () => {
    const { request } = setup(notify => {
      notify.emit('info', TERMINATED(), false)
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('done')
    })
    await assert.rejects(request.query('insert into t values (1)'), err => {
      assert.strictEqual(err.number, 2627, 'the error should be the one that terminated the statement')
      return true
    })
  })

  // msnodesqlv8 >= 5.6, when the statement fails after an earlier result and the batch carries on
  it('should reject with the error a statement was terminated by when it follows the message and does not end the batch', async () => {
    const { request } = setup(notify => {
      notify.emit('info', TERMINATED(), false)
      notify.fail(PRIMARY_KEY(), true)
      result('___return___', 0)(notify)
      notify.emit('done')
    })
    await assert.rejects(request.execute('insert_t'), err => {
      assert.strictEqual(err.number, 2627, 'the error should be the one that terminated the statement')
      return true
    })
  })

  // msnodesqlv8 2.0 could stop after the message that the statement was terminated (node-mssql #1126)
  it('should reject with the error a statement was terminated by when it comes before the message', async () => {
    const { request } = setup(notify => {
      notify.fail(PRIMARY_KEY(), true)
      notify.emit('info', TERMINATED(), false)
    })
    await assert.rejects(request.query('insert into t values (1)'), err => {
      assert.strictEqual(err.number, 2627, 'the error should be the one that terminated the statement')
      return true
    })
  })

  it('should reject with the message that a statement was terminated when no error says why', async () => {
    const { request } = setup(notify => {
      notify.emit('info', TERMINATED(), false)
      notify.emit('done')
    })
    await assert.rejects(request.query('insert into t values (1)'), err => {
      assert.strictEqual(err.number, 3621, 'the error should be the termination')
      return true
    })
  })

  // msnodesqlv8 >= 5.6: the batch carries on after an earlier statement's error, and the
  // message that a later statement was terminated comes ahead of the error that terminated it
  it('should reject with the last error when a later statement is terminated', async () => {
    const { request, pool } = setup(async notify => {
      notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
      await tick()
      notify.emit('info', TERMINATED(), false)
      notify.fail(PRIMARY_KEY(), true)
      await tick()
      result('a', 1)(notify)
      notify.emit('done')
    })
    await assert.rejects(request.query('raiserror(N\'Something went wrong\', 16, 1); insert into t values (1); select 1 as a'), err => {
      assert.strictEqual(err.number, 2627, 'the error should be the last one the batch reported')
      assert.deepStrictEqual(err.precedingErrors.map(e => e.number), [50000], 'the earlier error should precede it')
      return true
    })
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 >= 5.6: a procedure whose first statement fails reports the error ahead of the
  // message, and carries on to the select of the return value
  it('should reject an execute whose first statement is terminated, once the batch is done', async () => {
    let releasedBeforeDone
    const { request, pool } = setup(notify => {
      notify.fail(PRIMARY_KEY(), true)
      notify.emit('info', TERMINATED(), true)
      result('___return___', 0)(notify)
      releasedBeforeDone = pool.released
      notify.emit('done')
    })
    await assert.rejects(request.execute('insert_t'), err => {
      assert.strictEqual(err.number, 2627, 'the error should be the one that terminated the statement')
      return true
    })
    assert.strictEqual(releasedBeforeDone, 0, 'the connection should not be released before the batch is done')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should stream an error a statement was terminated by once', async () => {
    const { request } = setup(notify => {
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('info', TERMINATED(), false)
      notify.emit('done')
    })
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err))
    await new Promise(resolve => {
      request.on('done', resolve)
      request.query('insert into t values (1)')
    })
    assert.deepStrictEqual(errors.map(e => e.number), [2627], 'the error should be streamed once')
  })

  // msnodesqlv8 >= 5.6: 'done' as soon as the cancel is through, then an error from the read
  // the cancel cut short, then 'free' once the statement is released
  const cancels = {
    cancelQuery (callback) {
      setImmediate(() => {
        this.emit('done')
        callback(null)
        setImmediate(() => {
          this.fail(CANCELED(), false)
          setImmediate(() => this.emit('free'))
        })
      })
    }
  }

  // msnodesqlv8 >= 5.6. The connection goes back with the cancel, not at the statement's 'free'
  it('should reject a running query that is cancelled', async () => {
    const { request, notify, pool } = setup(notify => {
      result('a', 1)(notify)
      request.cancel()
    }, cancels)
    const freed = new Promise(resolve => notify.once('free', resolve))
    await assert.rejects(request.query('waitfor delay \'00:00:05\'; select 1 as a'), err => {
      assert.strictEqual(err.code, 'ECANCEL', 'the error should be a cancel')
      return true
    })
    assert.strictEqual(pool.released, 1, 'the connection should be released with the cancel')
    await freed
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 >= 5.6
  it('should stream a cancel once, then complete', async () => {
    const { request } = setup(notify => {
      result('a', 1)(notify)
      request.cancel()
    }, cancels)
    request.stream = true
    const errors = []
    let done = 0
    request.on('error', err => errors.push(err))
    await new Promise(resolve => {
      request.on('done', () => {
        done++
        resolve()
      })
      request.query('select * from streaming')
    })
    // the error the cancel cut the read short with comes after 'done'
    await tick()
    await tick()
    assert.deepStrictEqual(errors.map(e => e.code), ['ECANCEL'], 'only the cancel should be streamed as an error')
    assert.strictEqual(done, 1, 'the stream should complete once')
  })

  // msnodesqlv8 >= 5.6 can report a cancel the statement refused as done, and the query goes on
  it('should stream nothing a cancelled query emits after done', async () => {
    const { request, pool } = setup(notify => {
      result('a', 1)(notify)
      request.cancel()
    }, {
      cancelQuery (callback) {
        setImmediate(() => {
          this.emit('done')
          callback(null)
          setImmediate(() => {
            result('b', 2)(this)
            this.emit('rowcount', 1)
            this.emit('info', odbcError('Still running', 0, '01000'), false)
            this.fail(odbcError('Something went wrong', 50000, '42000'), false)
            this.emit('done')
          })
        })
      }
    })
    request.stream = true
    const events = []
    request.on('recordset', () => events.push('recordset'))
    request.on('row', () => events.push('row'))
    request.on('rowsaffected', () => events.push('rowsaffected'))
    request.on('info', () => events.push('info'))
    request.on('error', err => events.push(`error ${err.code}`))
    request.on('done', () => events.push('done'))
    request.query('select * from streaming')
    while (!events.includes('done')) await tick()
    await tick()
    await tick()
    assert.deepStrictEqual(events, ['recordset', 'row', 'error ECANCEL', 'done'], 'nothing should be streamed after done')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 < 5.6
  it('should complete a query whose cancel is refused', async () => {
    const { request } = setup(notify => {
      result('a', 1)(notify)
      request.cancel()
      setImmediate(() => setImmediate(() => notify.emit('done')))
    }, {
      cancelQuery (callback) {
        setImmediate(callback, REFUSED())
      }
    })
    const { recordset } = await request.query('select 1 as a')
    assert.deepStrictEqual(recordset, [{ a: 1 }], 'the query should complete')
  })

  // msnodesqlv8 5.1 to 5.5 note the first cancel, refused or not, and drop any after it
  it('should complete a query whose first cancel is refused and later ones dropped', async () => {
    let sent = false
    const { request } = setup(notify => {
      result('a', 1)(notify)
      request.cancel()
      setImmediate(() => setImmediate(() => {
        request.cancel()
        notify.emit('done')
      }))
    }, {
      getCancelSent: () => sent,
      cancelQuery (callback) {
        if (sent) return
        sent = true
        setImmediate(callback, REFUSED())
      }
    })
    const { recordset } = await request.query('select 1 as a')
    assert.deepStrictEqual(recordset, [{ a: 1 }], 'the query should complete')
  })

  // every msnodesqlv8 version cancels a paused query, and ends it with 'done' before calling back;
  // a stream paused part way through a result set is cancelled once the driver has handed over
  // the batch, so this query, whose batch is its last, ends first
  it('should stream a cancel of a paused query once, then complete with what was read', async () => {
    let paused = false
    const { request, pool } = setup(notify => {
      result('a', 1)(notify)
      notify.emit('rowcount', 1)
      result('b', 2)(notify)
      setImmediate(() => notify.emit('done'))
    }, {
      isPaused: () => paused,
      pauseQuery () { paused = true },
      resumeQuery () { paused = false },
      cancelQuery (callback) {
        setImmediate(() => {
          this.emit('done')
          callback(null)
        })
      }
    })
    request.stream = true
    const errors = []
    let completed = null
    request.on('error', err => errors.push(err))
    request.on('row', row => {
      if (row.b) {
        request.pause()
        request.cancel()
      }
    })
    await new Promise(resolve => {
      request.on('done', result => {
        completed = result
        resolve()
      })
      request.query('select * from streaming')
    })
    await tick()
    assert.deepStrictEqual(errors.map(e => e.code), ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.deepStrictEqual(completed.rowsAffected, [1], 'the stream should complete with the rows affected so far')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 >= 5.6 can fail the read a cancel cut short before the cancel is through
  it('should reject a cancelled query whose read fails before the cancel is through', async () => {
    const { request, pool } = setup(notify => request.cancel(), {
      cancelQuery (callback) {
        setImmediate(() => {
          this.fail(CANCELED(), false)
          this.emit('done')
          callback(null)
        })
      }
    })
    await assert.rejects(request.query('waitfor delay \'00:00:05\''), err => {
      assert.strictEqual(err.code, 'ECANCEL', 'the error should be a cancel')
      return true
    })
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should mark the connection broken when the link fails after a cancel', async () => {
    const { request, connection } = setup(notify => request.cancel(), {
      cancelQuery (callback) {
        setImmediate(() => {
          this.emit('done')
          callback(null)
          setImmediate(() => this.fail(odbcError('Communication link failure', 0, '08S01'), false))
        })
      }
    })
    await assert.rejects(request.query('select 1'))
    await tick()
    await tick()
    assert.strictEqual(connection.hasError, true, 'a link failure after a cancel should mark the connection as broken')
  })

  it('should reject a bulk load when the pool fails to lend a connection', async () => {
    const failure = new Error('acquire failed')
    const pool = {
      connected: true,
      config: {},
      acquire (request, callback) { callback(failure) }
    }
    const table = new sql.Table('t')
    table.columns.add('a', sql.Int)
    table.rows.add(1)

    // a bulk load that never settles would otherwise only end at mocha's timeout
    let timer
    const hang = new Promise((resolve, reject) => {
      timer = setTimeout(reject, 1000, new Error('bulk() should settle'))
    })
    try {
      await assert.rejects(Promise.race([new Request(pool).bulk(table), hang]), err => {
        assert.strictEqual(err, failure, 'the rejection should be the error the pool failed with')
        return true
      })
    } finally {
      clearTimeout(timer)
    }
  })

  // ODBC names the type of an identity column after the type it holds, as 'int identity'
  describe('identity columns', () => {
    afterEach(() => sql.valueHandler.clear())

    // msnodesqlv8 hands these numbers over as strings, as it is asked to
    const identity = (sqlType, value) => notify => {
      notify.emit('meta', [{ name: 'id', sqlType, size: 10, nullable: false }])
      notify.emit('row', 0)
      notify.emit('column', 0, value, false)
      notify.emit('done')
    }

    for (const [sqlType, value, expected, type] of [
      ['tinyint identity', '7', 7, sql.TinyInt],
      ['smallint identity', '709', 709, sql.SmallInt],
      ['int identity', '709', 709, sql.Int],
      // a bigint is read as a string, as it is from any other bigint column
      ['bigint identity', '9007199254740993', '9007199254740993', sql.BigInt],
      ['decimal() identity', '709', 709, sql.Decimal],
      ['numeric() identity', '709', 709, sql.Numeric]
    ]) {
      it(`should read a column whose type ODBC names '${sqlType}' as one of the type it holds`, async () => {
        const { request } = setup(identity(sqlType, value))
        const { recordset } = await request.query('select id from t')
        assert.strictEqual(recordset[0].id, expected, 'the value should be read as one of the type the column holds')
        assert.strictEqual(recordset.columns.id.type, type, 'the column should have the type it holds')
        assert.strictEqual(recordset.columns.id.identity, true, 'the column should be marked as an identity column')
      })
    }

    it('should hand the value of an identity column to the handler for the type it holds', async () => {
      sql.valueHandler.set(sql.TYPES.Int, () => 'handled')
      const { request } = setup(identity('int identity', '709'))
      const { recordset } = await request.query('select id from t')
      assert.strictEqual(recordset[0].id, 'handled', 'the value should be the one the handler returns')
    })

    it('should make a table that can be declared from a recordset with an identity column', async () => {
      const { request } = setup(identity('int identity', '709'))
      const { recordset } = await request.query('select id from t')
      assert.strictEqual(recordset.toTable('#t').declare(), 'create table [#t] ([id] int not null)', 'the column should be declared as the type it holds')
    })

    it('should stream an identity column as one of the type it holds', async () => {
      const { request } = setup(identity('int identity', '709'))
      request.stream = true
      const events = []
      request.on('recordset', columns => events.push(columns.id.type))
      request.on('row', row => events.push(row.id))
      await new Promise((resolve, reject) => {
        request.on('done', resolve)
        request.on('error', reject)
        request.query('select id from t')
      })
      assert.deepStrictEqual(events, [sql.Int, 709], 'the stream should emit the type the column holds, then a row read as one of that type')
    })

    it('should read an identity column as one of the type it holds in array row mode', async () => {
      const { request } = setup(identity('int identity', '709'))
      request.arrayRowMode = true
      const { recordset, columns } = await request.query('select id from t')
      assert.deepStrictEqual(recordset[0], [709], 'the row should be read as one of the type the column holds')
      assert.strictEqual(columns[0][0].type, sql.Int, 'the column should have the type it holds')
    })

    it('should mark only the identity columns as identity columns', async () => {
      const { request } = setup(notify => {
        notify.emit('meta', [
          { name: 'id', sqlType: 'int identity', size: 10, nullable: false },
          { name: 'n', sqlType: 'int', size: 10, nullable: false }
        ])
        notify.emit('done')
      })
      const { recordset } = await request.query('select id, n from t')
      assert.strictEqual(recordset.columns.id.identity, true, 'the identity column should be marked as one')
      assert.strictEqual(recordset.columns.n.identity, false, 'the other column should be marked as not being one')
    })
  })

  describe('duplicate column names', () => {
    for (const values of [[null, 2], [1, null], [null, null], [null, 2, null]]) {
      it(`should keep every value of ${JSON.stringify(values)} under the name they share`, async () => {
        const { request } = setup(notify => {
          notify.emit('meta', values.map(() => ({ name: 'id', sqlType: 'int', size: 4, nullable: true })))
          notify.emit('row', 0)
          values.forEach((value, index) => notify.emit('column', index, value, false))
          notify.emit('done')
        })
        const { recordset } = await request.query('select the ids')
        assert.deepStrictEqual(recordset[0], { id: values }, 'the values should be an array in query order')
      })
    }
  })

  describe('numbers', () => {
    afterEach(() => sql.valueHandler.clear())

    const column = (sqlType, value) => notify => {
      notify.emit('meta', [{ name: 'n', sqlType, size: 10, nullable: true }])
      notify.emit('row', 0)
      notify.emit('column', 0, value, false)
      notify.emit('done')
    }

    it('should hand a value handler a number msnodesqlv8 hands over as a string as a number', async () => {
      const given = []
      sql.valueHandler.set(sql.TYPES.Int, value => {
        given.push(value)
        return value + 1
      })
      const { request } = setup(column('int', '41'))
      const { recordset } = await request.query('select n from t')
      assert.deepStrictEqual(given, [41], 'the handler should be given the number')
      assert.strictEqual(recordset[0].n, 42, 'the value should be the one the handler returns')
    })
  })

  describe('sql_variant', () => {
    afterEach(() => sql.valueHandler.clear())

    // msnodesqlv8 reports the type of a column by its SQL Server name
    const variant = value => notify => {
      notify.emit('meta', [{ name: 'v', sqlType: 'sql_variant', size: 8016, nullable: true }])
      notify.emit('row', 0)
      notify.emit('column', 0, value, false)
      notify.emit('done')
    }

    it('should give a sql_variant column the type sql.Variant', async () => {
      const { request } = setup(variant('a'))
      const { recordset } = await request.query('select v from t')
      assert.strictEqual(recordset.columns.v.type, sql.TYPES.Variant)
    })

    it('should hand a sql_variant value to the value handler for sql.Variant', async () => {
      const given = []
      sql.valueHandler.set(sql.TYPES.Variant, value => {
        given.push(value)
        return { variant: value }
      })
      const { request } = setup(variant('5'))
      const { recordset } = await request.query('select v from t')
      assert.deepStrictEqual(given, [5], 'the handler should be given the number, as tedious gives it')
      assert.deepStrictEqual(recordset[0].v, { variant: 5 }, 'the value should be the one the handler returns')
    })
  })

  describe('binary parameters', () => {
    // the request, and the values it hands msnodesqlv8 to bind
    const bind = play => {
      const { request, connection } = setup(play)
      const values = []
      const queryRaw = connection.queryRaw
      connection.queryRaw = function (options, params) {
        values.push(...params)
        return queryRaw.call(this, options, params)
      }
      return { request, values }
    }

    // msnodesqlv8 binds a bare null as a char, which the server does not convert to a binary
    // type. msnodesqlv8 < 6.3 sent an empty buffer as NULL, so the request used to send one for
    // NULL; msnodesqlv8 >= 6.3 sends it as an empty value, which a binary(n) pads with zeros
    it('should bind a null binary, varbinary or image value as a varbinary null', async () => {
      const sample = Buffer.from([0x00, 0x01, 0xe2, 0x40])
      const { request, values } = bind(notify => {
        result('___return___', 0)(notify)
        notify.emit('done')
      })
      request.input('in', sql.Binary, sample)
      request.input('in2', sql.Binary, null)
      request.input('in4', sql.VarBinary, null)
      request.input('in6', sql.Image, undefined)
      await request.execute('p')
      assert.deepStrictEqual(values, [sample, driver.VarBinary(null), driver.VarBinary(null), driver.VarBinary(null)], 'each null should be bound as a varbinary null')
    })

    it('should bind an empty buffer as an empty buffer', async () => {
      const { request, values } = bind(notify => notify.emit('done'))
      request.input('b', sql.VarBinary, Buffer.alloc(0))
      await request.query('select @b as b')
      assert.deepStrictEqual(values, [Buffer.alloc(0)], 'an empty buffer should be bound as one')
    })
  })

  describe('a value handler that throws', () => {
    afterEach(() => sql.valueHandler.clear())

    // a handler for int columns that throws for the value 2, and notes each value it is given. It
    // throws what it is given, or else an Error
    const failOnTwo = (...args) => {
      const thrown = args.length ? args[0] : new Error('thrown by the handler')
      const given = []
      sql.valueHandler.set(sql.TYPES.Int, value => {
        given.push(value)
        if (value === 2) throw thrown
        return value * 10
      })
      return { given, thrown }
    }

    // msnodesqlv8 emits each value from the promise chain that fetches the rows, or, when the query
    // is resumed, from the resume. What the request's listener throws is noted rather than let
    // out: the chain would end the query with it as the driver's error, and the resume would
    // throw it to whatever resumed the stream
    const escaped = []
    afterEach(() => { escaped.length = 0 })
    const column = (notify, ...args) => {
      try {
        notify.emit('column', ...args)
      } catch (e) {
        escaped.push(e)
      }
    }

    // a result set of an int column with a row for each value
    const ints = (...values) => notify => {
      notify.emit('meta', [{ name: 'n', sqlType: 'int', size: 4, nullable: false }])
      for (const value of values) {
        notify.emit('row', 0)
        column(notify, 0, value, false)
      }
      notify.emit('rowcount', values.length)
    }

    // the query completes once each of `plays` has played
    const complete = (...plays) => notify => {
      for (const play of plays) play(notify)
      notify.emit('done')
      notify.emit('free')
    }

    const isHandlerError = thrown => err => {
      assert.ok(err instanceof RequestError, `the error should be a RequestError, got ${err.name}`)
      assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
      assert.strictEqual(err.originalError, thrown, 'the error should keep what the handler threw')
      assert.strictEqual(err.message, thrown.message, 'the error should have the message of what the handler threw')
      return true
    }

    const assertReleased = pool => {
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
      assert.deepStrictEqual(escaped, [], 'nothing should be thrown into msnodesqlv8')
    }

    it('should reject a query, give the connection back, and call no handler after it', async () => {
      const { given, thrown } = failOnTwo()
      const { request, pool } = setup(complete(ints(1, 2, 3), ints(4)))

      await assert.rejects(request.query('select n from t'), isHandlerError(thrown))
      assert.deepStrictEqual(given, [1, 2], 'no handler should be called once one has thrown')
      assertReleased(pool)
    })

    it('should reject a query in array row mode', async () => {
      const { thrown } = failOnTwo()
      const { request, pool } = setup(complete(ints(1, 2)))
      request.arrayRowMode = true

      await assert.rejects(request.query('select n from t'), isHandlerError(thrown))
      assertReleased(pool)
    })

    it('should call back with the error', async () => {
      const { thrown } = failOnTwo()
      const { request, pool } = setup(complete(ints(1, 2)))

      const [err, result] = await new Promise(resolve => request.query('select n from t', (...args) => resolve(args)))
      isHandlerError(thrown)(err)
      assert.strictEqual(result, undefined, 'there should be no result')
      assertReleased(pool)
    })

    it('should reject an execute', async () => {
      const { thrown } = failOnTwo()
      const returnValue = notify => {
        notify.emit('meta', [{ name: '___return___', sqlType: 'int', size: 4, nullable: false }])
        notify.emit('row', 0)
        column(notify, 0, 0, false)
      }
      const { request, pool } = setup(complete(ints(1, 2), returnValue))

      await assert.rejects(request.execute('p'), isHandlerError(thrown))
      assertReleased(pool)
    })

    it('should emit the error from a stream, then no more rows, then done', async () => {
      const { thrown } = failOnTwo()
      const json = notify => {
        notify.emit('meta', [{ name: 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B', sqlType: 'nvarchar', size: 4000, nullable: true }])
        notify.emit('row', 0)
        column(notify, 0, '[{"a":1}]', false)
      }
      const { request, pool } = setup(complete(ints(1, 2, 3), ints(4), json))
      request.stream = true
      const events = []
      request.on('row', row => events.push(row))
      request.on('error', err => events.push(err))
      await new Promise(resolve => {
        request.on('done', resolve)
        request.query('select n from t')
      })

      assert.strictEqual(events.length, 2, 'the stream should emit the row before the failure and the error, and nothing else')
      assert.deepStrictEqual(events[0], { n: 10 }, 'the row before the failure should be emitted')
      isHandlerError(thrown)(events[1])
      assertReleased(pool)
    })

    it('should reject with an Error made from what is thrown that is not one', async () => {
      failOnTwo(Symbol('not an error'))
      const { request, pool } = setup(complete(ints(1, 2)))

      await assert.rejects(request.query('select n from t'), err => {
        assert.ok(err instanceof RequestError, `the error should be a RequestError, got ${err.name}`)
        assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
        assert.ok(err.originalError instanceof Error, 'the error should keep an Error made from what was thrown')
        assert.strictEqual(err.message, 'Symbol(not an error)', 'the error should have what was thrown as its message')
        return true
      })
      assertReleased(pool)
    })

    it('should reject with the code of a request error, whatever the code of what was thrown', async () => {
      const { thrown } = failOnTwo(Object.assign(new TypeError('thrown with a code'), { code: 'ERR_INVALID_ARG_TYPE' }))
      const { request } = setup(complete(ints(1, 2)))

      await assert.rejects(request.query('select n from t'), isHandlerError(thrown))
    })

    for (const [what, make] of UNREADABLE_THROWS) {
      it(`should reject with an Error that has ${what} that is thrown as its cause`, async () => {
        const { thrown } = failOnTwo(make())
        const { request, pool } = setup(complete(ints(1, 2)))

        await assert.rejects(request.query('select n from t'), err => {
          assert.ok(err instanceof RequestError, `the error should be a RequestError, got ${err.name}`)
          assert.strictEqual(err.code, 'EREQUEST', 'the error should be a request error')
          assert.strictEqual(err.originalError.cause, thrown, 'the error should keep what was thrown as the cause of its original error')
          assert.strictEqual(err.message, 'A value handler threw a value that cannot be read.', 'the error should say that what was thrown cannot be read')
          return true
        })
        assertReleased(pool)
      })
    }

    // msnodesqlv8 reports an error from parsing JSON only to a stream; otherwise it logs it
    it('should keep no part of a JSON result after the failure', async () => {
      const { thrown } = failOnTwo()
      // a result in the column of FOR JSON output that is not JSON
      const brokenJson = notify => {
        notify.emit('meta', [{ name: 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B', sqlType: 'nvarchar', size: 4000, nullable: true }])
        notify.emit('row', 0)
        column(notify, 0, '[{"a":', false)
      }
      const { request, pool, connection } = setup(complete(ints(1, 2), brokenJson))
      pool.acquire = (request, callback) => callback(null, connection, { requestTimeout: 15000, parseJSON: true })
      request.stream = true
      const events = []
      request.on('row', row => events.push(row))
      request.on('error', err => events.push(err))
      await new Promise(resolve => {
        request.on('done', resolve)
        request.query('select n from t')
      })

      assert.strictEqual(events.length, 2, 'the stream should emit the row before the failure and the error, and nothing from the JSON result')
      isHandlerError(thrown)(events[1])
      assertReleased(pool)
    })

    it('should reject with an error that ends the batch after it, and keep it as a preceding error', async () => {
      const { thrown } = failOnTwo()
      const { request, pool } = setup(notify => {
        ints(1, 2)(notify)
        notify.fail(PRIMARY_KEY(), false)
        notify.emit('free')
      })

      await assert.rejects(request.query('select n from t; insert into t values (1)'), err => {
        assert.strictEqual(err.number, 2627, 'the error should be the one that ended the batch')
        assert.deepStrictEqual(err.precedingErrors.map(e => e.message), [thrown.message], 'the handler\'s error should precede it')
        return true
      })
      assertReleased(pool)
    })
  })

  describe('ODBC message prefixes', () => {
    // what goes in front of a message from the server through each driver, from the driver
    // itself, and from the driver manager
    const PREFIXES = [
      ['the server through SQL Server Native Client 11.0', '[Microsoft][SQL Server Native Client 11.0][SQL Server]'],
      ['SQL Server Native Client 11.0', '[Microsoft][SQL Server Native Client 11.0]'],
      ['the server through ODBC Driver 17', '[Microsoft][ODBC Driver 17 for SQL Server][SQL Server]'],
      ['ODBC Driver 17', '[Microsoft][ODBC Driver 17 for SQL Server]'],
      ['the server through ODBC Driver 18', '[Microsoft][ODBC Driver 18 for SQL Server][SQL Server]'],
      ['ODBC Driver 18', '[Microsoft][ODBC Driver 18 for SQL Server]'],
      ['the Windows driver manager', '[Microsoft][ODBC Driver Manager] '],
      ['the unixODBC driver manager', '[unixODBC][Driver Manager]']
    ]

    const informs = message => notify => {
      notify.emit('info', odbcError(message, 0, '01000'), false)
      notify.emit('done')
      notify.emit('free')
    }
    const infoMessages = async request => {
      const messages = []
      request.on('info', info => messages.push(info.message))
      await request.query('print \'Something to note\'')
      return messages
    }

    for (const [source, prefix] of PREFIXES) {
      it(`should take the prefix off an error from ${source}`, async () => {
        const { request } = setup(notify => {
          notify.fail(odbcError(`${prefix}Something went wrong`, 50000, '42000'), false)
          notify.emit('free')
        })
        await assert.rejects(request.query('select 1'), err => {
          assert.strictEqual(err.message, 'Something went wrong', 'the error should have the prefix taken off its message')
          return true
        })
      })

      it(`should take the prefix off an info message from ${source}`, async () => {
        const { request } = setup(informs(`${prefix}Something to note`))
        assert.deepStrictEqual(await infoMessages(request), ['Something to note'], 'the info message should have the prefix taken off')
      })
    }

    it('should keep what the server sent after the prefix', async () => {
      const { request } = setup(informs('[Microsoft][ODBC Driver 18 for SQL Server][SQL Server]  [Microsoft][ODBC Driver 18 for SQL Server]indented'))
      assert.deepStrictEqual(await infoMessages(request), ['  [Microsoft][ODBC Driver 18 for SQL Server]indented'], 'the info message should be what the server sent')
    })
  })

  describe('a callback that throws', () => {
    afterEach(handBackUnhandledErrors)

    for (const [method, args] of [['query', () => ['select 1']], ['bulk', () => [bulkTable()]]]) {
      it(`should be called once by ${method}()`, async () => {
        const pool = lend({})
        const request = new Request(pool)
        // cancelled while the pool finds it a connection, so that it calls back as soon as it has one
        const acquire = pool._acquire
        pool._acquire = () => {
          request.cancel()
          return acquire()
        }
        const thrown = new Error('thrown by the callback')
        const calls = []
        const unhandled = nextUnhandledError()

        request[method](...args(), err => {
          calls.push(err)
          throw thrown
        })

        assert.strictEqual(await unhandled, thrown, 'what the callback throws should reach the process')
        await tick()
        assert.deepStrictEqual(calls.map(err => err.message), ['Canceled.'], 'the callback should be called once, with the cancel')
        assert.strictEqual(pool.released, 1, 'the connection should be released once')
      })
    }

    // stands in for an msnodesqlv8 connection, whose table manager calls back as the driver's
    // does: from within the promise chains that look the table up and insert its rows, which
    // catch what the callback throws and call it again, with that as the driver's error
    const connect = lookUp => ({
      useNumericString: true,
      setUseNumericString (value) { this.useNumericString = value },
      tableMgr: () => ({
        bind (name, cb) {
          Promise.resolve(name).then(lookUp).then(columns => {
            const bulkMgr = {
              columns,
              insertRows (rows, callback) {
                Promise.resolve(rows).then(res => {
                  callback(null, res)
                }).catch(e => callback(e, null))
              }
            }
            cb(bulkMgr)
          }).catch(err => {
            cb(null, err)
          })
        }
      })
    })

    // what reaches the process; a throw the table manager catches never does, and would
    // otherwise only end the test at mocha's timeout
    const reachingProcess = () => {
      let timer
      const never = new Promise((resolve, reject) => {
        timer = setTimeout(reject, 1000, new Error('what the callback throws should reach the process'))
      })
      return Promise.race([nextUnhandledError(), never]).finally(() => clearTimeout(timer))
    }

    for (const [when, lookUp, calledBackWith] of [
      ['when the table is not found', () => [], 'Table was not found on the server.'],
      ['when a column changed after it was checked', table => {
        table.columns[0].name = 'a]'
        return [{ name: 'a' }]
      }, 'Invalid column name \'a]\'. A \']\' in a column name must be written as \']]\'.'],
      ['once the rows are inserted', () => [{ name: 'a' }], 1]
    ]) {
      it(`should be called once by msnodesqlv8 bulk() ${when}`, async () => {
        const table = bulkTable()
        const connection = connect(() => lookUp(table))
        const pool = lend(connection)
        const thrown = new Error('thrown by the callback')
        const calls = []
        const unhandled = reachingProcess()

        new Request(pool).bulk(table, (err, result) => {
          calls.push(err ? err.message : result.rowsAffected)
          throw thrown
        })

        assert.strictEqual(await unhandled, thrown, 'what the callback throws should reach the process')
        await tick()
        assert.deepStrictEqual(calls, [calledBackWith], 'the callback should be called once, with how the bulk load ended')
        assert.strictEqual(pool.released, 1, 'the connection should be released once')
        assert.strictEqual(connection.useNumericString, true, 'the connection should go back with numeric strings on')
      })
    }
  })

  // msnodesqlv8 throws, rather than calls back, for a query on a connection it has closed
  describe('a request msnodesqlv8 throws on', () => {
    const CLOSED = () => { throw new Error('[msnodesql] Connection is closed.') }

    // stands in for an msnodesqlv8 connection, which bulk loads through its table manager
    const connect = driver => Object.assign({
      useNumericString: true,
      setUseNumericString (value) { this.useNumericString = value }
    }, driver)

    // a request that never settles would otherwise only end at mocha's timeout
    const settled = async (promise, what) => {
      let timer
      const hang = new Promise((resolve, reject) => {
        timer = setTimeout(reject, 1000, new Error(`${what} should settle`))
      })
      try {
        return await Promise.race([promise, hang])
      } finally {
        clearTimeout(timer)
      }
    }

    const isWhatWasThrown = err => {
      assert.ok(err instanceof RequestError, `the rejection should be a RequestError, got ${err.name}`)
      assert.strictEqual(err.code, 'EREQUEST', 'the rejection should be a request error')
      assert.strictEqual(err.message, '[msnodesql] Connection is closed.', 'the rejection should carry what msnodesqlv8 threw')
      return true
    }

    it('should reject a query and give the connection back', async () => {
      const pool = lend(connect({ queryRaw: CLOSED }))

      await assert.rejects(settled(new Request(pool).query('select 1'), 'query()'), isWhatWasThrown)
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    const created = (statement, callback) => {
      setImmediate(callback, null)
      return new EventEmitter()
    }
    for (const [step, create, driver] of [
      ['looking the table up', false, { tableMgr: () => ({ bind: CLOSED }) }],
      ['creating the table', true, { queryRaw: CLOSED }],
      ['looking up the table it created', true, { queryRaw: created, tableMgr: () => ({ bind: CLOSED }) }]
    ]) {
      it(`should reject a bulk load when it throws ${step}, and give the connection back`, async () => {
        const connection = connect(driver)
        const pool = lend(connection)
        await assert.rejects(settled(new Request(pool).bulk(bulkTable(create)), 'bulk()'), isWhatWasThrown)
        assert.strictEqual(pool.released, 1, 'the connection should be released once')
        assert.strictEqual(connection.useNumericString, true, 'the connection should go back with numeric strings on')
      })
    }
  })

  // the driver's query timeout ends the batch on an error with SQLSTATE HYT00 and the number 0,
  // which is followed by 'free', not 'done'
  describe('a request timeout', () => {
    const TIMEOUT = () => odbcError('[Microsoft][ODBC Driver 17 for SQL Server]Query timeout expired', 0, 'HYT00')
    const TIMES_OUT = notify => {
      notify.fail(TIMEOUT(), false)
      notify.emit('free')
    }
    const DELAY = 'waitfor delay \'00:00:05\''

    const isTheTimeout = err => {
      assert.ok(err instanceof RequestError, `the timeout should be a RequestError, got ${err.name}`)
      assert.strictEqual(err.code, 'ETIMEOUT', 'the timeout should have the code that tedious gives it')
      assert.strictEqual(err.number, undefined, 'the timeout should have no error number, as it does not come from SQL Server')
      assert.strictEqual(err.state, 'HYT00', 'the timeout should keep its SQLSTATE as its state')
      assert.strictEqual(err.message, 'Query timeout expired', 'the timeout should keep the message of the driver')
      assert.strictEqual(err.originalError.sqlstate, 'HYT00', 'the error of the driver should be kept')
      return true
    }

    for (const [method, run] of [
      ['query', request => request.query(DELAY)],
      ['execute', request => request.execute('p')],
      ['batch', request => request.batch(DELAY)]
    ]) {
      it(`should reject ${method}() with ETIMEOUT`, async () => {
        const { request, pool } = setup(TIMES_OUT)
        await assert.rejects(run(request), isTheTimeout)
        await tick()
        assert.strictEqual(pool.released, 1, 'the connection should be released once')
      })
    }

    // msnodesqlv8 >= 5.6
    it('should reject with ETIMEOUT after an error that does not end the batch', async () => {
      const { request } = setup(notify => {
        notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
        TIMES_OUT(notify)
      })
      await assert.rejects(request.query(`raiserror(N'Something went wrong', 16, 1); ${DELAY}`), err => {
        isTheTimeout(err)
        assert.deepStrictEqual(err.precedingErrors.map(e => [e.code, e.number]), [['EREQUEST', 50000]], 'the error before the timeout should keep its code and number')
        return true
      })
    })

    it('should stream a timeout with ETIMEOUT, then complete', async () => {
      const { request, pool } = setup(TIMES_OUT)
      request.stream = true
      const errors = []
      request.on('error', err => errors.push(err))
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query(DELAY)
      await completed
      assert.strictEqual(errors.length, 1, 'the timeout should be streamed once')
      isTheTimeout(errors[0])
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    it('should reject a bulk load whose table is not created in time with ETIMEOUT', async () => {
      const connection = {
        useNumericString: true,
        setUseNumericString (value) { this.useNumericString = value },
        queryRaw (statement, callback) {
          setImmediate(callback, TIMEOUT())
          return new EventEmitter()
        },
        tableMgr: () => assert.fail('the table should not be looked up once its creation has timed out')
      }
      const pool = lend(connection)
      await assert.rejects(new Request(pool).bulk(bulkTable(true)), isTheTimeout)
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    // tedious has no error like it
    it('should leave a connection timeout (HYT01) as a request error', async () => {
      const { request } = setup(notify => {
        notify.fail(odbcError('Connection timeout expired', 0, 'HYT01'), false)
        notify.emit('free')
      })
      await assert.rejects(request.query(DELAY), err => {
        assert.strictEqual(err.code, 'EREQUEST', 'only a query timeout should have the code ETIMEOUT')
        assert.strictEqual(err.number, 0, 'the error should keep the number of the driver')
        return true
      })
    })
  })

  describe('stream back pressure', () => {
    const { Writable, pipeline } = require('node:stream')
    const BATCH = 50

    // Plays `recordsets` ([column, row count] each) the way msnodesqlv8's reader does: it
    // fetches a result set's rows BATCH at a time and hands them over until it is paused. What
    // it does after a pause part way through a batch is what differs: up to 4.x it goes on as if
    // the batch was handed over; 5.0 to 5.5 do too, and when resumed after the last batch of a
    // result set, move on to the next one a second time; 5.6 waits for the rest of the batch,
    // unless it was paused on the batch's last row, and 6 waits whatever comes next. 6 also ends a
    // cancelled query itself, after calling the cancel back: at its next fetch, or as soon as it is
    // paused, whether it is paused already or only later, as 6.2.1 does. `timeOutAtFetch` names a fetch that does not
    // come back before the request times out, and `failAtEnd` ends the query on an error; a query
    // that ends on an error emits 'free' and no 'done', as msnodesqlv8 does. The query emits
    // 'submitted' as soon as it is sent, and `beginDelay` holds back the end of its first statement.
    const reader = (version, recordsets, { timeOutAtFetch, failAtEnd, beginDelay } = {}) => {
      const pausedAt = []
      const calls = []
      let notify = null
      let queried = false
      let handle = false
      let token = null
      let cancelSent = false
      let fetches = 0
      let set = 0
      let read = 0
      let batch = null
      let index = 0
      let paused = false
      let running = true
      let cancelled = false

      const meta = () => [{ name: recordsets[set][0], sqlType: 'int', size: 4, nullable: false }]

      const fetch = () => {
        const data = []
        while (data.length < BATCH && read < recordsets[set][1]) data.push(++read)
        // a fetch that comes back short has reached the end of the result set
        return { data, endOfRows: data.length < BATCH }
      }

      const isPaused = () => paused

      // handing over a row can pause the query, which stops the loop
      const dispatchRows = () => {
        if (!batch) return
        while (!isPaused() && index < batch.data.length) {
          notify.emit('row', index)
          notify.emit('column', 0, batch.data[index++], false)
        }
      }

      const nextResult = () => setImmediate(() => {
        if (!running) return
        if (cancelled) return endCancelled()
        set++
        read = 0
        if (set < recordsets.length) {
          notify.emit('meta', meta())
          dispatch()
        } else if (failAtEnd) {
          fail(Object.assign(new Error('Something went wrong'), { code: 50000, sqlstate: '42000' }))
        } else {
          running = false
          notify.emit('done')
          notify.emit('free')
        }
      })

      const fail = err => {
        running = false
        notify.fail(err, false)
        setImmediate(() => notify.emit('free'))
      }

      // 6 ends a cancelled query with 'done' as well as 'free', once
      const endCancelled = () => {
        if (!running) return
        running = false
        notify.fail(CANCELED(), false)
        setImmediate(() => {
          notify.emit('done')
          notify.emit('free')
        })
      }

      const dispatch = () => {
        if (!running || paused) return
        if (cancelled) return endCancelled()
        if (++fetches === timeOutAtFetch) {
          return setTimeout(fail, 10, Object.assign(new Error('Query timeout expired'), { code: 0, sqlstate: 'HYT00' }))
        }
        setImmediate(() => {
          if (!running) return
          batch = fetch()
          index = 0
          dispatchRows()
          if (version === '5.6' && paused && index < batch.data.length) return
          if (version === '6' && paused) return
          if (batch.endOfRows) {
            nextResult()
          } else {
            dispatch()
          }
        })
      }

      // up to 5.6 every version cancels a paused query, and ends it with 'done' before calling
      // back; before 5.6 a query that is neither paused nor polling is not cancelled
      const sendCancel = callback => {
        if (version === '6') {
          calls.push('cancel')
          return setImmediate(() => {
            callback(null)
            cancelled = true
            if (paused) endCancelled()
          })
        }
        if (version !== '5.6' && !paused) {
          calls.push('cancel refused')
          return setImmediate(callback, new Error('Error: [msnodesql] cancel only supported for statements where polling is enabled.'))
        }
        calls.push('cancel')
        running = false
        setImmediate(() => {
          notify.emit('done')
          callback(null)
        })
      }

      const query = {
        isPaused,
        pauseQuery () {
          calls.push('pause')
          pausedAt.push(batch ? `${index} of ${batch.data.length}` : 'before the first batch')
          paused = true
          if (version === '6' && cancelled) endCancelled()
        },
        resumeQuery () {
          calls.push('resume')
          paused = false
          dispatchRows()
          if (paused) return
          if (version !== '2.x to 4.x' && batch && batch.endOfRows && index >= batch.data.length) {
            nextResult()
          } else {
            dispatch()
          }
        },
        // from 5.0 a query is sent one cancel: one made before the query has a statement waits
        // for it, and a repeat is dropped without calling back
        cancelQuery (callback) {
          if (version !== '2.x to 4.x') {
            if (cancelSent) return calls.push('cancel dropped')
            if (!handle) {
              token = callback
              return
            }
            cancelSent = true
          }
          sendCancel(callback)
        }
      }
      if (version !== '2.x to 4.x') query.getCancelSent = () => cancelSent

      return {
        pausedAt,
        calls,
        fetches: () => fetches,
        queried: () => queried,
        query,
        play (emitter) {
          notify = emitter
          queried = true
          const begin = () => {
            handle = true
            if (token) {
              const callback = token
              token = null
              cancelSent = true
              sendCancel(callback)
            }
            if (!running) return
            notify.emit('meta', meta())
            dispatch()
          }
          notify.emit('submitted')
          if (beginDelay) {
            setTimeout(begin, beginDelay)
          } else {
            begin()
          }
        }
      }
    }

    const setupReader = (version, recordsets, options) => {
      const query = reader(version, recordsets, options)
      return { ...setup(query.play, query.query), pausedAt: query.pausedAt, calls: query.calls, fetches: query.fetches, queried: query.queried }
    }

    const rowsOf = recordsets => recordsets.flatMap(([column, count]) => Array.from({ length: count }, (_, i) => `${column}=${i + 1}`))

    // the rows the stream hands to a writable that takes one at a time, so that it is paused
    // throughout
    const pipeToSlowWritable = request => new Promise((resolve, reject) => {
      const rows = []
      const writable = new Writable({
        objectMode: true,
        highWaterMark: 1,
        write (row, encoding, callback) {
          rows.push(Object.entries(row).map(([column, value]) => `${column}=${value}`).join())
          setImmediate(callback)
        }
      })
      writable.on('finish', () => resolve(rows))
      request.on('error', reject)
      request.pipe(writable)
    })

    // a short last batch in the first result set, a last batch of one row in the next, and a
    // short last batch in the last
    const RECORDSETS = [['a', 75], ['b', 51], ['c', 120]]

    for (const version of ['2.x to 4.x', '5.0 to 5.5', '5.6']) {
      it(`should pipe every row of every result set with msnodesqlv8 ${version}`, async () => {
        const { request, pausedAt } = setupReader(version, RECORDSETS)
        const completed = request.query('select a; select b; select c')
        const rows = await pipeToSlowWritable(request)
        await completed
        assert.deepStrictEqual(rows, rowsOf(RECORDSETS), 'every row should arrive once, in order, under its own column')
        assert.ok(pausedAt.length > 0, 'the driver should have been paused')
        assert.deepStrictEqual(pausedAt.filter(at => at !== `${BATCH} of ${BATCH}`), [], 'the driver should only be paused once it has handed over a whole batch')
      })
    }

    it('should emit nothing while a stream is paused, and complete once it is resumed', async () => {
      const { request, notify } = setupReader('5.6', [['a', 75]])
      request.stream = true
      const rows = []
      let completed = false
      request.on('row', row => {
        rows.push(row.a)
        if (rows.length === 60) request.pause()
      })
      request.on('done', () => { completed = true })
      const finished = new Promise(resolve => notify.once('done', resolve))
      const result = request.query('select a')

      await finished
      await tick()
      assert.strictEqual(rows.length, 60, 'no row should be emitted while the stream is paused')
      assert.strictEqual(completed, false, 'the stream should not complete while rows are waiting')

      request.resume()
      await result
      assert.deepStrictEqual(rows, rowsOf([['a', 75]]).map(row => Number(row.slice(2))), 'the waiting rows should be emitted once the stream is resumed')
      assert.strictEqual(completed, true, 'the stream should complete once it has emitted the waiting rows')
    })

    it('should stream a cancel of a paused stream without emitting the rows still waiting', async () => {
      const { request, notify, pool } = setupReader('5.6', [['a', 75]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row.a)
        if (rows.length === 10) request.pause()
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      // the driver goes on to the end of its batch
      while (!notify.isPaused()) await tick()
      request.cancel()
      await completed
      assert.strictEqual(rows.length, 10, 'no row should be emitted after the stream was paused')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    it('should cancel a paused stream once the driver has handed over its batch', async () => {
      const { request, pausedAt, calls } = setupReader('5.6', [['a', 75]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row.a)
        if (rows.length === 10) {
          request.pause()
          request.cancel()
        }
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      await completed
      assert.strictEqual(rows.length, 10, 'no row should be emitted after the stream was paused')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
      assert.deepStrictEqual(pausedAt, ['50 of 50'], 'the driver should be paused at the end of its batch')
      assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the driver should be cancelled once it is paused')
    })

    it('should cancel a paused stream at the start of the next result set', async () => {
      const { request, calls } = setupReader('5.6', [['a', 30], ['b', 30]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row)
        if (rows.length === 10) {
          request.pause()
          request.cancel()
        }
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a; select b')

      await completed
      assert.strictEqual(rows.length, 10, 'no row should be emitted after the stream was paused')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
      assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the driver should be paused and cancelled once, before it reads the next result set')
    })

    it('should not pause a driver that is ending the query when a paused stream is cancelled', async () => {
      const { request, notify, calls } = setupReader('5.6', [['a', 75]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row.a)
        if (rows.length === 60) request.pause()
      })
      // once the driver has handed over its last, short batch it goes on to end the query
      notify.on('column', (index, value) => {
        if (value === 75) setImmediate(() => request.cancel())
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      await completed
      assert.strictEqual(rows.length, 60, 'no row should be emitted after the stream was paused')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'a stream that drops rows should report the cancel')
      assert.deepStrictEqual(calls, [], 'the driver should be left to end the query')
    })

    it('should stream a cancel of a paused stream whose query has ended with rows still waiting', async () => {
      const { request, notify, pool } = setupReader('5.6', [['a', 75]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row.a)
        if (rows.length === 60) request.pause()
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      const finished = new Promise(resolve => notify.once('done', resolve))
      request.query('select a')

      await finished
      await tick()
      request.cancel()
      await completed
      assert.strictEqual(rows.length, 60, 'no row should be emitted after the stream was paused')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'a stream that drops rows should report the cancel')
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    it('should keep the driver paused for a cancel made while a stream emits its waiting rows', async () => {
      const { request, notify, calls } = setupReader('5.0 to 5.5', [['a', 200]])
      request.stream = true
      const rows = []
      const errors = []
      let completedAfter = null
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        if (row.a === 10) request.pause()
        if (row.a === 30) request.cancel()
      })
      // a listener after the one that cancels
      request.on('row', row => rows.push(row.a))
      const completed = new Promise(resolve => request.on('done', () => {
        completedAfter = rows.length
        resolve()
      }))
      request.query('select a')

      // the driver goes on to the end of its batch, then the stream is resumed
      while (!notify.isPaused()) await tick()
      request.resume()
      await completed
      assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the driver should not be resumed under the cancel')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be the only error')
      assert.deepStrictEqual(rows, Array.from({ length: 50 }, (_, i) => i + 1), 'the rows handed over before the cancel was through should be emitted in order')
      assert.strictEqual(completedAfter, 50, 'the stream should complete after its last row')
    })

    it('should go on piping every row when msnodesqlv8 refuses a cancel', async () => {
      const { request, calls } = setupReader('2.x to 4.x', [['a', 75], ['b', 51]])
      request.on('row', row => {
        if (row.a === 5) request.cancel()
      })
      const completed = request.query('select a; select b')
      const rows = await pipeToSlowWritable(request)
      await completed
      assert.strictEqual(calls[0], 'cancel refused', 'the cancel should have been refused')
      assert.deepStrictEqual(rows, rowsOf([['a', 75], ['b', 51]]), 'a query whose cancel is refused should run to the end')
    })

    it('should complete a cancelled paused stream once a fetch under way times out', async () => {
      const { request, calls } = setupReader('5.0 to 5.5', [['a', 200]], { timeOutAtFetch: 3 })
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => rows.push(row.a))
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      // the third fetch does not come back
      while (rows.length < 100) await tick()
      await tick()
      request.pause()
      request.cancel()
      await completed
      assert.deepStrictEqual(calls, [], 'the driver should not be paused or cancelled part way through a fetch')
      assert.deepStrictEqual(errors, ['ETIMEOUT', 'ECANCEL'], 'the timeout and then the cancel should be streamed')
      assert.strictEqual(rows.length, 100, 'no row should be emitted after the stream was paused')
    })

    it('should report a cancel of a paused stream although an earlier cancel was refused', async () => {
      const { request, calls } = setupReader('2.x to 4.x', [['a', 75]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row.a)
        // refused, as the driver is not paused, but only once the next cancel is under way
        if (rows.length === 10) request.cancel()
        if (rows.length === 13) {
          request.pause()
          request.cancel()
        }
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      await completed
      assert.deepStrictEqual(calls, ['cancel refused', 'pause', 'cancel'], 'the second cancel should go through at the end of the batch')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel that went through should be streamed')
      assert.strictEqual(rows.length, 13, 'no row should be emitted after the stream was paused')
    })

    it('should hold the driver back from the start for a stream paused before its query', async () => {
      const { request, notify, calls, fetches } = setupReader('5.0 to 5.5', [['a', 75]])
      request.stream = true
      request.pause()
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => rows.push(row.a))
      const started = new Promise(resolve => notify.once('meta', resolve))
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      await started
      await tick()
      await tick()
      assert.strictEqual(fetches(), 0, 'the driver should fetch nothing while the stream is paused')
      request.cancel()
      await completed
      assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the driver should be paused before it fetches, and cancelled there')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
      assert.strictEqual(rows.length, 0, 'no row should be emitted')
    })

    it('should complete a cancelled paused stream whose query ends on an error', async () => {
      const { request, notify, pool } = setupReader('5.6', [['a', 75]], { failAtEnd: true })
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row.a)
        if (rows.length === 60) request.pause()
      })
      notify.on('column', (index, value) => {
        if (value === 75) setImmediate(() => request.cancel())
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      await completed
      assert.strictEqual(rows.length, 60, 'no row should be emitted after the stream was paused')
      assert.deepStrictEqual(errors, ['EREQUEST', 'ECANCEL'], 'the error and then the cancel should be streamed')
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    it('should emit what was waiting in order to every listener when one resumes the stream', async () => {
      const { request } = setupReader('5.6', [['a', 120]])
      request.stream = true
      const rows = []
      request.on('row', row => {
        if (row.a === 10) {
          request.pause()
          setTimeout(() => request.resume(), 5)
        }
        // a stream that is not paused can be resumed all the same
        if (row.a > 10 && row.a < 15) request.resume()
      })
      // a listener after the one that resumes
      request.on('row', row => rows.push(row.a))
      await request.query('select a')
      assert.deepStrictEqual(rows, Array.from({ length: 120 }, (_, i) => i + 1), 'every listener should get the rows in order')
    })

    it('should complete as cancelled a stream cancelled and paused again while it emits what was waiting', async () => {
      const { request, notify } = setupReader('5.6', [['a', 30]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row.a)
        if (rows.length === 5) request.pause()
        if (rows.length === 10) {
          request.cancel()
          request.pause()
        }
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      const finished = new Promise(resolve => notify.once('done', resolve))
      request.query('select a')

      // the query ends while the stream is paused, and the stream is resumed after it
      await finished
      await tick()
      request.resume()
      await completed
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
      assert.strictEqual(rows.length, 10, 'no row should be emitted after the stream was paused')
    })

    // 2.x to 4.x send a cancel as soon as it is made, where 5.x hold one made before the query has a
    // statement until it has one
    it('should cancel a paused stream whose first statement is still running once the statement ends', async () => {
      const { request, calls, fetches, queried, pool } = setupReader('2.x to 4.x', [['a', 75]], { beginDelay: 20 })
      request.stream = true
      const errors = []
      request.on('error', err => errors.push(err.code))
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      while (!queried()) await tick()
      request.pause()
      request.cancel()
      const running = calls.slice()
      await completed
      assert.deepStrictEqual(running, ['pause'], 'the query should not be cancelled while its first statement runs')
      assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be cancelled where it stops, at its first result set')
      assert.strictEqual(fetches(), 0, 'the driver should fetch nothing')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    it('should cancel a stream paused before its first statement ends, after a cancel made while it was flowing', async () => {
      const { request, calls, queried } = setupReader('5.0 to 5.5', [['a', 75]], { beginDelay: 10 })
      request.stream = true
      const errors = []
      request.on('error', err => errors.push(err.code))
      const completed = new Promise(resolve => request.on('done', resolve))
      request.query('select a')

      while (!queried()) await tick()
      // msnodesqlv8 holds this cancel until the query has a statement, and refuses it then
      request.cancel()
      request.pause()
      request.cancel()
      await completed
      assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the driver should be paused at once, so that the cancel is accepted')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    })

    // a stream that is paused after it is cancelled, by its listener or by the stream it is piped
    // into, within the batch msnodesqlv8 is handing over
    for (const [cancelAt, pauseAt] of [[10, 10], [10, 20]]) {
      it(`should leave a stream cancelled while it was flowing to end in msnodesqlv8 6 when it is paused after the cancel (rows ${cancelAt} and ${pauseAt})`, async () => {
        const { request, notify, calls, pool } = setupReader('6', [['a', 75]])
        request.stream = true
        const errors = []
        let rows = 0
        request.on('error', err => errors.push(err.code))
        request.on('row', () => {
          if (++rows === cancelAt) request.cancel()
          if (rows === pauseAt) request.pause()
        })
        const freed = new Promise(resolve => notify.once('free', () => resolve(true)))
        const completed = new Promise(resolve => request.on('done', resolve))
        request.query('select a')

        await completed
        const ended = await Promise.race([freed, new Promise(resolve => setTimeout(resolve, 100, false))])
        assert.deepStrictEqual(calls, ['cancel', 'pause'], 'the driver should be cancelled, then paused at the end of its batch')
        assert.strictEqual(ended, true, 'msnodesqlv8 should end the cancelled query and release its statement')
        assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
        assert.strictEqual(pool.released, 1, 'the connection should be released once')
      })
    }

    // a stream resumed while its query executes leaves the query held back, and so paused, until it
    // stops at its first result set, and a cancel made meanwhile is made there
    for (const version of ['2.x to 4.x', '5.0 to 5.5', '5.6']) {
      it(`should cancel a stream resumed while its query executes once the query stops at its first result set with msnodesqlv8 ${version}`, async () => {
        const { request, calls, fetches, queried, pool } = setupReader(version, [['a', 75]], { beginDelay: 10 })
        request.stream = true
        const rows = []
        const errors = []
        request.on('error', err => errors.push(err.code))
        request.on('row', row => rows.push(row.a))
        const completed = new Promise(resolve => request.on('done', resolve))
        // as toReadableStream() pauses a request before it runs it, and is read, and its request
        // cancelled, while the query executes
        request.pause()
        request.query('select a')

        while (!queried()) await tick()
        request.resume()
        request.cancel()
        const executing = calls.slice()
        await completed
        assert.deepStrictEqual(executing, ['pause'], 'the query should be neither resumed nor cancelled while it executes')
        assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be cancelled once it stops at its first result set, rather than resumed')
        assert.strictEqual(fetches(), 0, 'the driver should fetch nothing')
        assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
        assert.deepStrictEqual(rows, [], 'no row should be emitted')
        assert.strictEqual(pool.released, 1, 'the connection should be released once')
      })
    }

    it('should hold the driver back again once a cancel made while the stream was flowing is refused', async () => {
      const { request, calls } = setupReader('5.0 to 5.5', [['a', 175]])
      request.stream = true
      const errors = []
      let rows = 0
      request.on('error', err => errors.push(err.code))
      request.on('row', () => {
        if (++rows === 10) {
          request.cancel()
          request.pause()
        }
      })
      const completed = request.query('select a')

      // msnodesqlv8 5.0 to 5.5 refuse to cancel a query that is still reading, so it goes on to its
      // next full batch
      while (!calls.includes('pause')) await tick()
      assert.deepStrictEqual(calls, ['cancel refused', 'pause'], 'the driver should be paused at the end of a batch once the cancel is refused')
      request.resume()
      await completed
      assert.strictEqual(rows, 175, 'every row should be streamed once the stream is resumed')
      assert.deepStrictEqual(errors, [], 'a refused cancel should not be streamed as an error')
    })

    it('should not emit the rows of a cancelled paused stream that a listener resumes', async () => {
      const { request, notify } = setupReader('5.6', [['a', 75], ['b', 30]])
      request.stream = true
      const rows = []
      const errors = []
      request.on('error', err => errors.push(err.code))
      request.on('row', row => {
        rows.push(row)
        if (rows.length === 60) request.pause()
      })
      // the next result set's 'recordset' waits ahead of its rows, and its listener resumes the stream
      request.on('recordset', () => request.resume())
      const completed = new Promise(resolve => request.on('done', resolve))
      const finished = new Promise(resolve => notify.once('done', resolve))
      request.query('select a; select b')

      await finished
      await tick()
      request.cancel()
      await completed
      assert.strictEqual(rows.length, 60, 'no row should be emitted after the stream was paused and cancelled')
      assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    })

    it('should run a stream that is held back to the end once nothing reads it', async () => {
      const { request, pool, calls } = setupReader('5.6', [['a', 75], ['b', 120]])
      const failure = new Error('the destination failed')
      let written = 0
      const destination = new Writable({
        objectMode: true,
        highWaterMark: 1,
        write (row, encoding, callback) {
          setImmediate(callback, ++written === 20 ? failure : null)
        }
      })
      const completed = new Promise(resolve => request.on('done', resolve))
      const failed = new Promise(resolve => pipeline(request.toReadableStream(), destination, resolve))
      request.query('select a; select b')

      assert.strictEqual(await failed, failure, 'the pipeline should fail with the destination\'s error')
      await completed
      assert.deepStrictEqual(calls, ['pause', 'resume'], 'the driver, held back at the end of its batch, should be resumed to run to the end')
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    })

    it('should leave a cancel of a request that is no longer streaming to msnodesqlv8', async () => {
      const { request, notify, calls } = setupReader('2.x to 4.x', [['a', 120]])
      request.stream = true
      request.pause()
      request.stream = false
      notify.once('column', () => setImmediate(() => request.cancel()))
      const result = await request.query('select a')
      assert.deepStrictEqual(calls, ['cancel refused'], 'the driver should not be paused for the cancel')
      assert.strictEqual(result.recordset.length, 120, 'a query whose cancel is refused should run to the end')
    })

    it('should not pause the driver for a request that is no longer streaming', async () => {
      const { request, calls } = setupReader('5.6', [['a', 75]])
      request.stream = true
      request.pause()
      request.stream = false
      const result = await request.query('select a')
      assert.strictEqual(result.recordset.length, 75, 'every row should be read')
      assert.deepStrictEqual(calls, [], 'the driver should not be paused')
    })
  })

  // the events a streamed request emits, in order, up to a tick after `run` settles, so that
  // anything it emits after it has completed is caught too
  const streamed = async (request, run) => {
    const events = []
    request.stream = true
    request.on('row', row => events.push(['row', row]))
    request.on('error', err => events.push(['error', err.number]))
    request.on('done', () => events.push(['done']))
    await run(request)
    await tick()
    return events
  }

  // every version: a batch that completes emits 'done', then 'free' once its statement is released
  it('should resolve once when the batch completes', async () => {
    const { request, pool } = setup(notify => {
      result('a', 1)(notify)
      notify.emit('done')
      notify.emit('free')
    })
    const { recordset } = await request.query('select 1 as a')
    assert.deepStrictEqual(recordset, [{ a: 1 }], 'the row should be returned')
    await tick()
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should complete a stream once when the batch completes', async () => {
    const { request, pool } = setup(notify => {
      result('a', 1)(notify)
      notify.emit('done')
      notify.emit('free')
    })
    const events = await streamed(request, r => r.query('select 1 as a'))
    assert.deepStrictEqual(events, [['row', { a: 1 }], ['done']], 'the row should be streamed, then done once')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // every version: an error that ends the batch is emitted with more=false, and no 'done'
  // follows it, only 'free' once the statement is released
  it('should reject once when an error ends the batch and the statement is released', async () => {
    const { request, pool } = setup(notify => {
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('free')
    })
    await assert.rejects(request.query('insert into t values (1)'), err => {
      assert.ok(err instanceof RequestError, 'the error should be a RequestError')
      assert.strictEqual(err.number, 2627, 'the error should be the one that ended the batch')
      return true
    })
    await tick()
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should stream an error that ends the batch, then complete', async () => {
    const { request, pool } = setup(notify => {
      result('a', 1)(notify)
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('free')
    })
    const events = await streamed(request, r => r.query('select 1 as a; insert into t values (1)'))
    assert.deepStrictEqual(events, [['row', { a: 1 }], ['error', 2627], ['done']],
      'the row and the error should be streamed, then done once')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should stream an error that ends the batch of an execute, then complete', async () => {
    const { request, pool } = setup(notify => {
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('free')
    })
    const events = await streamed(request, r => r.execute('p'))
    assert.deepStrictEqual(events, [['error', 2627], ['done']], 'the error should be streamed, then done once')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should stream a timeout, then complete', async () => {
    // the driver's query timeout ends the batch on an error like any other
    const { request, pool } = setup(notify => {
      notify.fail(odbcError('Query timeout expired', 0, 'HYT00'), false)
      notify.emit('free')
    })
    const events = await streamed(request, r => r.query('waitfor delay \'00:00:05\''))
    // a timeout has no error number
    assert.deepStrictEqual(events, [['error', undefined], ['done']], 'the timeout should be streamed, then done once')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // every version: pausing and then resuming a query that has ended, or resuming one that
  // ended while it was paused, puts it back at the head of the connection's work queue, where it
  // holds up the next query, so `calls` records the pauses, resumes and cancels that reach the query
  const pausable = (calls, query = {}) => {
    let paused = false
    return Object.assign({
      isPaused: () => paused,
      pauseQuery () {
        paused = true
        calls.push('pause')
      },
      resumeQuery () {
        paused = false
        calls.push('resume')
      },
      cancelQuery () {
        calls.push('cancel')
      }
    }, query)
  }

  const completion = (request, run) => new Promise(resolve => {
    request.once('done', resolve)
    run(request)
  })

  // a result set of `count` rows of one column
  const rows = (name, count) => notify => {
    notify.emit('meta', [{ name, sqlType: 'int', size: 4, nullable: false }])
    for (let i = 0; i < count; i++) {
      notify.emit('row', i)
      notify.emit('column', 0, i, false)
    }
  }

  it('should stop pausing and resuming a query once the batch completes', async () => {
    const calls = []
    const { request } = setup(async notify => {
      rows('a', 50)(notify)
      await tick()
      request.resume()
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    request.on('row', row => {
      if (row.a === 49) request.pause()
    })
    await completion(request, r => r.query('select a from t'))
    request.pause()
    request.resume()
    assert.deepStrictEqual(calls, ['pause', 'resume'], 'only the pause at the end of the batch and its resume should reach the query')
  })

  it('should stop pausing and resuming a query once an error ends the batch', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.fail(PRIMARY_KEY(), false)
      setImmediate(() => notify.emit('free'))
    }, pausable(calls))
    request.stream = true
    // as a stream that is still being read when the error arrives pauses and resumes the request,
    // before msnodesqlv8 emits 'free'
    request.on('error', () => {
      request.pause()
      request.resume()
      setImmediate(() => {
        request.pause()
        request.resume()
      })
    })
    await completion(request, r => r.query('insert into t values (1)'))
    request.pause()
    request.resume()
    assert.deepStrictEqual(calls, [], 'no pause or resume after the error should reach the query')
  })

  // msnodesqlv8 >= 5.1 emits the errors that end a batch together, before it releases the statement
  it('should not pause or resume a query while the errors that end its batch are emitted', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.fail(odbcError('There is already an object named \'t\' in the database.', 2714, '42S01'), true)
      notify.fail(odbcError('Could not create constraint or index. See previous errors.', 1750, '42000'), false)
      setImmediate(() => notify.emit('free'))
    }, pausable(calls))
    request.stream = true
    request.on('error', () => {
      request.pause()
      request.resume()
      setImmediate(() => {
        request.pause()
        request.resume()
      })
    })
    await completion(request, r => r.query('create table t (id int constraint pk primary key)'))
    await tick()
    assert.deepStrictEqual(calls, [], 'no pause or resume while the batch was ending, or after, should reach the query')
  })

  // msnodesqlv8 >= 5.6
  it('should pause a query on an error that does not end the batch once the error is handled', async () => {
    const calls = []
    let paused
    let resumed
    const { request } = setup(async notify => {
      notify.emit('submitted')
      notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
      await tick()
      paused = calls.slice()
      request.resume()
      resumed = calls.slice()
      // the driver stops at the next result set while it is paused, and reads on once resumed
      rows('a', 0)(notify)
      await tick()
      notify.emit('row', 0)
      notify.emit('column', 0, 0, false)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const received = []
    request.on('error', () => request.pause())
    request.on('row', row => received.push(row))
    await completion(request, r => r.query('raiserror(N\'Something went wrong\', 16, 1); select 0 as a'))
    assert.deepStrictEqual(paused, ['pause'], 'a pause on an error that does not end the batch should reach the query')
    assert.deepStrictEqual(resumed, ['pause'], 'the resume after it should wait until the query stops at its next result set')
    assert.deepStrictEqual(calls, ['pause', 'resume'], 'the resume after it should reach the query then')
    assert.deepStrictEqual(received, [{ a: 0 }], 'the rows after the error should be streamed')
  })

  // msnodesqlv8 >= 5.1 emits the errors that end a batch together, before it releases the statement
  it('should not cancel a query while the errors that end its batch are emitted', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.fail(odbcError('There is already an object named \'t\' in the database.', 2714, '42S01'), true)
      notify.fail(odbcError('Could not create constraint or index. See previous errors.', 1750, '42000'), false)
      setImmediate(() => notify.emit('free'))
    }, pausable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => {
      errors.push(err.code)
      if (errors.length === 1) request.cancel()
    })
    await completion(request, r => r.query('create table t (id int constraint pk primary key)'))
    assert.deepStrictEqual(errors, ['EREQUEST', 'EREQUEST'], 'only the errors should be streamed')
    assert.deepStrictEqual(calls, [], 'the cancel should not reach the query, which had ended')
  })

  // msnodesqlv8 >= 5.6
  it('should cancel a query on an error that does not end the batch once the error is handled', async () => {
    const calls = []
    let onError
    const { request } = setup(notify => {
      notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
    }, pausable(calls, {
      cancelQuery (callback) {
        calls.push('cancel')
        setImmediate(() => {
          this.emit('done')
          callback(null)
          setImmediate(() => this.emit('free'))
        })
      }
    }))
    request.stream = true
    const errors = []
    request.on('error', err => {
      errors.push(err.code)
      if (errors.length === 1) {
        request.cancel()
        onError = calls.slice()
      }
    })
    await completion(request, r => r.query('raiserror(N\'Something went wrong\', 16, 1); waitfor delay \'00:00:05\''))
    await tick()
    assert.deepStrictEqual(onError, [], 'the cancel should wait until the error has been handled')
    assert.deepStrictEqual(calls, ['cancel'], 'the cancel should then reach the query, which carried on')
    assert.deepStrictEqual(errors, ['EREQUEST', 'ECANCEL'], 'the error and then the cancel should be streamed')
  })

  // msnodesqlv8 >= 5.6: a paused stream is cancelled when the query next stops, here at the start
  // of the next result set
  it('should leave a query that is cancelled on an error that does not end the batch to the cancel', async () => {
    const calls = []
    const { request } = setup(async notify => {
      notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
      await tick()
      rows('a', 1)(notify)
    }, pausable(calls, {
      cancelQuery (callback) {
        calls.push('cancel')
        setImmediate(() => {
          this.emit('done')
          callback(null)
          setImmediate(() => this.emit('free'))
        })
      }
    }))
    request.stream = true
    const errors = []
    request.on('error', err => {
      errors.push(err.code)
      if (errors.length === 1) {
        request.pause()
        request.cancel()
      }
    })
    await completion(request, r => r.query('raiserror(N\'Something went wrong\', 16, 1); select 0 as a'))
    await tick()
    assert.deepStrictEqual(errors, ['EREQUEST', 'ECANCEL'], 'the error and then the cancel should be streamed')
    assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be paused only to be cancelled')
  })

  // msnodesqlv8 >= 3 stops the query's reader a few ticks before it emits 'done', and from 5.1.9
  // resuming a stopped reader releases its statement again
  it('should not resume a query whose reader has stopped', async () => {
    const calls = []
    const reader = { running: true }
    const { request } = setup(async notify => {
      notify.emit('rowcount', 1)
      reader.running = false
      await tick()
      request.resume()
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls, { queryWorker: reader }))
    request.stream = true
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('update t set a = 1'))
    assert.deepStrictEqual(calls, ['pause'], 'only the pause while the reader ran should reach the query')
  })

  it('should not pause a query whose reader has stopped', async () => {
    const calls = []
    const reader = { running: true }
    const { request } = setup(async notify => {
      notify.emit('rowcount', 1)
      reader.running = false
      await tick()
      request.pause()
      request.resume()
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls, { queryWorker: reader }))
    request.stream = true
    await completion(request, r => r.query('update t set a = 1'))
    assert.deepStrictEqual(calls, [], 'no pause or resume after the reader stopped should reach the query')
  })

  // msnodesqlv8 2 has no reader to check, so only the error tells the request that the query has ended
  it('should not resume a paused query once an error has ended it', async () => {
    const calls = []
    const { request } = setup(async notify => {
      notify.fail(PRIMARY_KEY(), false)
      await tick()
      request.resume()
      await tick()
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    request.on('error', () => {})
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('insert into t values (1)'))
    assert.deepStrictEqual(calls, ['pause'], 'only the pause made before the query ran should reach it')
  })

  // msnodesqlv8 can give the last error of a statement that fails first more=false, and carry on
  // to the statements after it
  it('should resume a query that goes on to a result set after an error with nothing more to follow', async () => {
    const calls = []
    let resumed
    const { request } = setup(async notify => {
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      await tick()
      request.resume()
      resumed = calls.slice()
      notify.emit('row', 0)
      notify.emit('column', 0, 1, false)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const received = []
    request.on('error', () => {})
    request.on('row', row => received.push(row))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('insert into t values (1); select 1 as a'))
    assert.deepStrictEqual(resumed, ['pause', 'resume'], 'the resume should reach the query, which carried on')
    assert.deepStrictEqual(received, [{ a: 1 }], 'the rows after the error should be streamed')
  })

  // msnodesqlv8 fetches as soon as it is resumed, and again once 'meta' is handled
  it('should resume a query that goes on to a result set after the stream was resumed on an error with nothing more to follow', async () => {
    const calls = []
    let atMeta
    let resumed
    const { request, pool } = setup(async notify => {
      notify.fail(PRIMARY_KEY(), false)
      await tick()
      request.resume()
      await tick()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      atMeta = calls.slice()
      await tick()
      resumed = calls.slice()
      notify.emit('row', 0)
      notify.emit('column', 0, 1, false)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const received = []
    request.on('error', () => {})
    request.on('row', row => received.push(row))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('insert into t values (1); select 1 as a'))
    assert.deepStrictEqual(atMeta, ['pause'], 'the query should stay held until it has handled the start of its result set')
    assert.deepStrictEqual(resumed, ['pause', 'resume'], 'the resume should reach the query once it goes on to a result set')
    assert.deepStrictEqual(received, [{ a: 1 }], 'the rows after the error should be streamed')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should cancel a query that goes on to a result set after it was cancelled on an error with nothing more to follow', async () => {
    const calls = []
    const { request } = setup(async notify => {
      notify.fail(PRIMARY_KEY(), false)
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      await tick()
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls, {
      cancelQuery (callback) {
        calls.push('cancel')
        setImmediate(() => {
          this.emit('done')
          callback(null)
          setImmediate(() => this.emit('free'))
        })
      }
    }))
    request.stream = true
    const errors = []
    request.on('error', err => {
      errors.push(err.code)
      if (errors.length === 1) request.cancel()
    })
    await completion(request, r => r.query('insert into t values (1); select 1 as a'))
    await tick()
    assert.deepStrictEqual(calls, ['cancel'], 'the cancel should reach the query once it carries on')
    assert.deepStrictEqual(errors, ['EREQUEST', 'ECANCEL'], 'the error and then the cancel should be streamed')
  })

  it('should not pause a query on an error that does not end the batch unless the stream was paused', async () => {
    const calls = []
    const { request } = setup(async notify => {
      notify.fail(odbcError('Something went wrong', 50000, '42000'), true)
      await tick()
      rows('a', 1)(notify)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    request.on('error', () => {})
    await completion(request, r => r.query('raiserror(N\'Something went wrong\', 16, 1); select 0 as a'))
    assert.deepStrictEqual(calls, [], 'the query should not be paused')
  })

  it('should complete a paused stream as cancelled when it is cancelled after an error ends the batch', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.fail(PRIMARY_KEY(), false)
      setImmediate(() => notify.emit('free'))
    }, pausable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => {
      errors.push(err.code)
      if (errors.length === 1) {
        request.pause()
        request.cancel()
      }
    })
    await completion(request, r => r.query('insert into t values (1)'))
    assert.deepStrictEqual(errors, ['EREQUEST', 'ECANCEL'], 'the error and then the cancel should be streamed')
    assert.deepStrictEqual(calls, [], 'the cancel should not reach the query, which had ended')
  })

  // msnodesqlv8 2.0 ends a statement's error with more=true and the message that the statement
  // was terminated, and then nothing follows
  it('should stop pausing and resuming a query once its statement is terminated', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.fail(PRIMARY_KEY(), true)
      notify.emit('info', TERMINATED(), false)
    }, pausable(calls))
    request.stream = true
    await new Promise(resolve => {
      request.once('error', () => setImmediate(resolve))
      request.query('insert into t values (1)')
    })
    request.pause()
    request.resume()
    assert.deepStrictEqual(calls, [], 'no pause or resume after the statement was terminated should reach the query')
  })

  // msnodesqlv8 >= 2.4 gives the errors of a set more=true until the last, and a message that the
  // statement was terminated between them settles the request before the last error arrives
  it('should not pause or resume a query whose request was settled by the termination of its statement', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.fail(PRIMARY_KEY(), true)
      notify.emit('info', TERMINATED(), false)
      notify.fail(odbcError('Something went wrong', 50000, '42000'), false)
    }, pausable(calls))
    await assert.rejects(request.query('insert into t values (1)'), err => {
      assert.strictEqual(err.number, 2627, 'the error should be the one that terminated the statement')
      return true
    })
    // as toReadableStream() does with a request it is given to run again
    request.stream = true
    request.pause()
    request.resume()
    assert.deepStrictEqual(calls, [], 'no pause or resume after the request was settled should reach the query')
  })

  it('should not cancel a query whose reader has stopped', async () => {
    const calls = []
    const reader = { running: true }
    const { request } = setup(async notify => {
      notify.emit('rowcount', 1)
      reader.running = false
      await tick()
      request.cancel()
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls, { queryWorker: reader }))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    await completion(request, r => r.query('update t set a = 1'))
    assert.deepStrictEqual(errors, [], 'the stream should complete without a cancel')
    assert.deepStrictEqual(calls, [], 'the cancel should not reach the query, whose reader had stopped')
  })

  it('should complete a paused stream as cancelled when it is cancelled after its reader has stopped', async () => {
    const calls = []
    const reader = { running: true }
    const { request } = setup(async notify => {
      notify.emit('rowcount', 1)
      reader.running = false
      await tick()
      request.cancel()
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls, { queryWorker: reader }))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('update t set a = 1'))
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed')
    assert.deepStrictEqual(calls, ['pause'], 'only the pause made before the query ran should reach it')
  })

  it('should not cancel a query once an error ends the batch', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.fail(PRIMARY_KEY(), false)
      setImmediate(() => notify.emit('free'))
    }, pausable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => {
      errors.push(err.code)
      request.cancel()
    })
    await completion(request, r => r.query('insert into t values (1)'))
    assert.deepStrictEqual(errors, ['EREQUEST'], 'only the error should be streamed')
    assert.deepStrictEqual(calls, [], 'the cancel should not reach the query, which had ended')
  })

  it('should not cancel a query for the error it is completed with', async () => {
    const calls = []
    const { request } = setup(notify => {
      notify.emit('info', TERMINATED(), false)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => {
      errors.push(err.number)
      request.cancel()
    })
    await completion(request, r => r.query('insert into t values (1)'))
    assert.deepStrictEqual(errors, [3621], 'the termination should be streamed')
    assert.deepStrictEqual(calls, [], 'the cancel should not reach the query, which had ended')
  })
  // every version: msnodesqlv8 cancels a paused query by freeing its statement, and a query held
  // back before its first result set still runs the statements ahead of it, which have none. A free
  // that lands while msnodesqlv8 reads on to the next result can crash the process
  const cancellable = (calls, query = {}) => pausable(calls, {
    // msnodesqlv8 ends a paused query once its cancel is through
    cancelQuery (callback) {
      calls.push('cancel')
      setImmediate(() => {
        this.emit('done')
        callback(null)
      })
    },
    ...query
  })

  // a held stream that is cancelled should complete without being resumed
  const cancelled = (request, run) => {
    let timer
    return Promise.race([
      completion(request, run),
      new Promise((resolve, reject) => {
        timer = setTimeout(reject, 1000, new Error('the cancelled stream should complete'))
      })
    ]).finally(() => clearTimeout(timer))
  }

  it('should cancel a query held back before its first result set once it stops at one', async () => {
    const calls = []
    let running
    let movingOn
    let atResultSet
    const { request, pool } = setup(async notify => {
      request.cancel()
      running = calls.slice()
      // the row count of a statement ahead, and a message that has SQL Server send it at once
      notify.emit('rowcount', 1)
      notify.emit('info', odbcError('flush', 50000, '01000'), false)
      await tick()
      movingOn = calls.slice()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      atResultSet = calls.slice()
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('insert into t values (1); raiserror(\'flush\', 0, 1) with nowait; waitfor delay \'00:00:01\'; select a from t'))
    assert.deepStrictEqual(running, ['pause'], 'the query should not be cancelled while it runs')
    assert.deepStrictEqual(movingOn, ['pause'], 'the query should not be cancelled while it moves on to its result set')
    assert.deepStrictEqual(atResultSet, ['pause', 'cancel'], 'the query should be cancelled once it stops at its result set')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should cancel a query held back before it starts once it stops at its first result set', async () => {
    const calls = []
    let beforeStart
    const { request, pool } = setup(async notify => {
      request.cancel()
      beforeStart = calls.slice()
      // msnodesqlv8 starts a query it has been sent, though it is paused
      notify.emit('submitted')
      notify.emit('rowcount', 1)
      await tick()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('update t set a = 1; select a from t'))
    assert.deepStrictEqual(beforeStart, ['pause'], 'the query should not be cancelled before it starts, as it goes on to run')
    assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be cancelled once it stops at its result set')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should keep a query held back before its first result set paused when the stream is resumed after a cancel', async () => {
    const calls = []
    let resumed
    const { request, pool } = setup(async notify => {
      request.cancel()
      // as a readable stream that is read after its request is cancelled resumes the request
      request.resume()
      resumed = calls.slice()
      await tick()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('update t set a = 1; select a from t'))
    assert.deepStrictEqual(resumed, ['pause'], 'the query should not be resumed while it is being cancelled')
    assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be cancelled once it stops at its result set')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 < 5.6 can give the last error of a statement that fails more=false, and still carry
  // on to the statements after it
  it('should cancel a query held back before its first result set at that result set when it is cancelled after an error', async () => {
    const calls = []
    let afterError
    const { request, pool } = setup(async notify => {
      notify.fail(PRIMARY_KEY(), false)
      request.cancel()
      afterError = calls.slice()
      await tick()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('insert into t values (1); select a from t'))
    assert.deepStrictEqual(afterError, ['pause'], 'the query should not be cancelled while it moves on to its result set')
    assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be cancelled once it stops at its result set')
    assert.deepStrictEqual(errors, ['EREQUEST', 'ECANCEL'], 'the error and then the cancel should be streamed')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should report a query held back before its first result set that ends without one as cancelled', async () => {
    const calls = []
    const { request, pool } = setup(async notify => {
      request.cancel()
      notify.emit('rowcount', 1)
      await tick()
      notify.emit('done')
      notify.emit('free')
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('update t set a = 1'))
    assert.deepStrictEqual(calls, ['pause'], 'the cancel should not reach the query, which needed none to end')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // the statements ahead of the first result set run on, and an error among them is streamed
  it('should report a query held back before its first result set that times out first as cancelled, after the timeout', async () => {
    const calls = []
    const { request, pool } = setup(async notify => {
      request.cancel()
      await tick()
      notify.fail(odbcError('Query timeout expired', 0, 'HYT00'), false)
      setImmediate(() => notify.emit('free'))
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('waitfor delay \'00:00:05\'; select a from t'))
    assert.deepStrictEqual(calls, ['pause'], 'the cancel should not reach the query, which the timeout ended')
    assert.deepStrictEqual(errors, ['ETIMEOUT', 'ECANCEL'], 'the timeout and then the cancel should be streamed')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 5.x sends a query one cancel. A cancel made before the query had a statement goes
  // out once it has one, and on Linux with ODBC Driver 17 msnodesqlv8 cancels a query itself on a
  // timeout; either way the query held back was paused, so that cancel goes through
  it('should report a query held back before its first result set as cancelled when msnodesqlv8 has sent it a cancel by then', async () => {
    const calls = []
    let cancelSent = false
    const { request, pool } = setup(async notify => {
      request.cancel()
      cancelSent = true
      await tick()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      await tick()
      notify.emit('done')
      notify.emit('free')
    }, cancellable(calls, { getCancelSent: () => cancelSent }))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('update t set a = 1; select a from t'))
    assert.deepStrictEqual(calls, ['pause'], 'msnodesqlv8 should not be sent a second cancel')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 6 holds a cancelled paused query back itself until nothing is under way, and then
  // ends it: the cancel's callback, HY008, 'done' and 'free'
  const cancellableOn6 = calls => pausable(calls, {
    cancelQuery (callback) {
      calls.push('cancel')
      setImmediate(() => {
        callback(null)
        this.fail(odbcError('Operation canceled', 0, 'HY008'), false)
        this.emit('done')
        this.emit('free')
      })
    }
  })

  it('should cancel a query held back before its first result set at once with msnodesqlv8 6', async () => {
    driverPackage.version = '6.0.0'
    const calls = []
    let running
    const { request, pool } = setup(async notify => {
      notify.emit('submitted')
      await tick()
      request.cancel()
      running = calls.slice()
    }, cancellableOn6(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('insert into t values (1); raiserror(\'flush\', 0, 1) with nowait; waitfor delay \'00:00:01\'; select a from t'))
    assert.deepStrictEqual(running, ['pause', 'cancel'], 'the query should be cancelled at once')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'only the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should cancel a query held back before its first result set once it stops at one when the msnodesqlv8 version is unknown', async () => {
    delete require.cache[STUB_PACKAGE]
    const calls = []
    let running
    const { request, pool } = setup(async notify => {
      request.cancel()
      running = calls.slice()
      await tick()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('update t set a = 1; select a from t'))
    assert.deepStrictEqual(running, ['pause'], 'the query should not be cancelled while it runs')
    assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be cancelled once it stops at its result set')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // msnodesqlv8 6 takes one cancel per query. It refuses any other in its callback, a tick later,
  // and ends the query on the one it took: the cancel's callback, HY008, 'done' and 'free'
  const cancellableOnceOn6 = calls => pausable(calls, {
    cancelQuery (callback) {
      if (calls.includes('cancel')) {
        calls.push('cancel refused')
        setImmediate(callback, new Error('[msnodesql] cannot cancel query (cancel already requested)'))
        return
      }
      calls.push('cancel')
      setImmediate(() => setImmediate(() => {
        callback(null)
        this.fail(odbcError('Operation canceled', 0, 'HY008'), false)
        this.emit('done')
        this.emit('free')
      }))
    }
  })

  it('should reject a request cancelled twice as cancelled with msnodesqlv8 6', async () => {
    driverPackage.version = '6.0.0'
    const calls = []
    const { request, pool } = setup(notify => {
      notify.emit('submitted')
      request.cancel()
      request.cancel()
    }, cancellableOnceOn6(calls))
    let timer
    const settled = new Promise((resolve, reject) => {
      timer = setTimeout(reject, 1000, new Error('the cancelled request should settle'))
      request.query('waitfor delay \'00:00:02\'; select 1 as a').then(resolve, resolve)
    }).finally(() => clearTimeout(timer))
    const result = await settled
    assert.strictEqual(result && result.code, 'ECANCEL', 'the request should be rejected as cancelled')
    assert.deepStrictEqual(calls, ['cancel'], 'msnodesqlv8 should be sent one cancel')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should report a paused stream cancelled twice as cancelled with msnodesqlv8 6', async () => {
    driverPackage.version = '6.0.0'
    const calls = []
    const { request, pool } = setup(notify => {
      notify.emit('submitted')
      request.cancel()
      request.cancel()
    }, cancellableOnceOn6(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('waitfor delay \'00:00:02\'; select 1 as a'))
    assert.deepStrictEqual(calls, ['pause', 'cancel'], 'msnodesqlv8 should be sent one cancel')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // every version: msnodesqlv8 starts a query a tick or more after queryRaw(), and emits 'submitted'
  // once it has. Its resume() fetches at once, and a query that is still executing, or moving on
  // through statements with no result, fails the fetch with a 'Function sequence error' (HY010).
  // After 'meta' the driver calls dispatch(), which returns while it is paused
  it('should not resume a query held back before its first result set until it stops at one', async () => {
    const calls = []
    let executing
    let atMeta
    const { request } = setup(async notify => {
      notify.emit('submitted')
      await tick()
      // as a readable stream that is read while the query still executes resumes the request
      request.resume()
      executing = calls.slice()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      atMeta = calls.slice()
      await tick()
      notify.emit('row', 0)
      notify.emit('column', 0, 1, false)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const received = []
    request.on('row', row => received.push(row))
    // a listener that resumes the stream at its result set does so while the driver emits 'meta'
    request.on('recordset', () => {
      request.pause()
      request.resume()
    })
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('waitfor delay \'00:00:01\'; select 1 as a'))
    assert.deepStrictEqual(executing, ['pause'], 'the query should not be resumed while it executes')
    assert.deepStrictEqual(atMeta, ['pause'], 'the query should not be resumed before it stops at its result set')
    assert.deepStrictEqual(calls, ['pause', 'resume'], 'the query should be resumed once it stops at its result set')
    assert.deepStrictEqual(received, [{ a: 1 }], 'the row should be streamed once')
  })

  it('should not resume a query held back once it runs until it stops at its first result set', async () => {
    const calls = []
    let movingOn
    let atMeta
    const { request } = setup(async notify => {
      notify.emit('submitted')
      notify.emit('rowcount', 1)
      await tick()
      request.resume()
      movingOn = calls.slice()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      atMeta = calls.slice()
      await tick()
      notify.emit('row', 0)
      notify.emit('column', 0, 1, false)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const received = []
    request.on('row', row => received.push(row))
    request.once('rowsaffected', () => request.pause())
    await completion(request, r => r.query('update t set a = 1; select a from t'))
    assert.deepStrictEqual(movingOn, ['pause'], 'the query should not be resumed while it moves on to its result set')
    assert.deepStrictEqual(atMeta, ['pause'], 'the query should not be resumed before it stops at its result set')
    assert.deepStrictEqual(calls, ['pause', 'resume'], 'the query should be resumed once it stops at its result set')
    assert.deepStrictEqual(received, [{ a: 1 }], 'the row should be streamed once')
  })

  it('should not resume a query held back before its first result set that ends without one', async () => {
    const calls = []
    const { request } = setup(async notify => {
      notify.emit('submitted')
      await tick()
      request.resume()
      notify.emit('rowcount', 1)
      await tick()
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const affected = []
    request.on('rowsaffected', count => affected.push(count))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('waitfor delay \'00:00:01\'; update t set a = 1'))
    assert.deepStrictEqual(calls, ['pause'], 'the query should not be resumed, as it needed no resume to end')
    assert.deepStrictEqual(affected, [1], 'the rows affected should be streamed')
  })

  // a cancel made while the query of a resumed stream is still held back is made where the query
  // stops, as it is for a stream that was never resumed
  it('should cancel a query held back while it moves on to its first result set without resuming it', async () => {
    const calls = []
    let movingOn
    const { request, pool } = setup(async notify => {
      notify.emit('submitted')
      notify.emit('rowcount', 1)
      await tick()
      // as a readable stream that is read, and its request then cancelled, while the query moves
      // on through statements with no result
      request.resume()
      request.cancel()
      movingOn = calls.slice()
      await tick()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
    }, cancellable(calls))
    request.stream = true
    const errors = []
    request.on('error', err => errors.push(err.code))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await cancelled(request, r => r.query('update t set a = 1; waitfor delay \'00:00:01\'; select a from t'))
    assert.deepStrictEqual(movingOn, ['pause'], 'the query should be neither resumed nor cancelled while it moves on to its result set')
    assert.deepStrictEqual(calls, ['pause', 'cancel'], 'the query should be cancelled once it stops at its result set, rather than resumed')
    assert.deepStrictEqual(errors, ['ECANCEL'], 'the cancel should be streamed as an error')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  // until msnodesqlv8 starts a query, resuming it fetches nothing: it only has the query start
  // unpaused, as it did before
  it('should resume a query held back before it runs as soon as it is resumed', async () => {
    const calls = []
    let beforeStart
    const { request } = setup(async notify => {
      // as a readable stream that is read before msnodesqlv8 starts the query resumes the request
      request.resume()
      beforeStart = calls.slice()
      notify.emit('submitted')
      rows('a', 1)(notify)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const received = []
    request.on('row', row => received.push(row))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('waitfor delay \'00:00:01\'; select 0 as a'))
    assert.deepStrictEqual(beforeStart, ['pause', 'resume'], 'the query should be resumed before it starts, so that it starts unpaused')
    assert.deepStrictEqual(received, [{ a: 0 }], 'the row should be streamed once')
  })

  // msnodesqlv8 6 raises what a paused query brings back only once it is resumed
  it('should resume a query held back before its first result set at once with msnodesqlv8 6', async () => {
    driverPackage.version = '6.0.0'
    const calls = []
    let executing
    const { request } = setup(async notify => {
      notify.emit('submitted')
      await tick()
      // as a readable stream that is read while the query still executes resumes the request
      request.resume()
      executing = calls.slice()
      notify.emit('meta', [{ name: 'a', sqlType: 'int', size: 4, nullable: false }])
      notify.emit('row', 0)
      notify.emit('column', 0, 1, false)
      notify.emit('done')
      notify.emit('free')
    }, pausable(calls))
    request.stream = true
    const received = []
    request.on('row', row => received.push(row))
    // as toReadableStream() pauses a request before it runs it
    request.pause()
    await completion(request, r => r.query('waitfor delay \'00:00:01\'; select 1 as a'))
    assert.deepStrictEqual(executing, ['pause', 'resume'], 'the query should be resumed at once')
    assert.deepStrictEqual(received, [{ a: 1 }], 'the row should be streamed once')
  })
})

describe('pool acquire', () => {
  afterEach(handBackUnhandledErrors)

  for (const callback of [false, true]) {
    it(`should explain a pool acquire timeout through the ${callback ? 'callback' : 'promise'} API`, async () => {
      const tarn = require('tarn')
      const pool = new BasePool({})
      pool.pool = new tarn.Pool({
        create: () => Promise.resolve({}),
        destroy: () => Promise.resolve(),
        min: 0,
        max: 1,
        acquireTimeoutMillis: 20
      })
      const connection = await pool.pool.acquire().promise
      const emitted = []
      pool.on('error', err => emitted.push(err))
      try {
        const acquiring = callback
          ? new Promise((resolve, reject) => {
            assert.strictEqual(pool.acquire({}, (err, connection) => err ? reject(err) : resolve(connection)), pool)
          })
          : pool.acquire({})
        await assert.rejects(acquiring, err => {
          assert.ok(err instanceof tarn.TimeoutError)
          assert.strictEqual(err.message, 'Failed to acquire a connection from the pool: operation timed out for an unknown reason')
          assert.ok(err.stack.startsWith(`${err.name}: ${err.message}`))
          assert.deepStrictEqual(emitted, [err])
          return true
        })
      } finally {
        pool.pool.release(connection)
        await pool.pool.destroy()
      }
    })
  }

  it('should preserve the timeout error and its original message', async () => {
    const { TimeoutError } = require('tarn')
    const pool = new BasePool({})
    const timeout = new TimeoutError('Failed to connect to localhost:1433 in 15000ms')
    timeout.code = 'CUSTOM'
    pool.pool = { acquire: () => ({ promise: Promise.reject(timeout) }) }
    pool.on('error', () => {})
    await assert.rejects(pool.acquire({}), err => {
      assert.strictEqual(err, timeout)
      assert.strictEqual(err.code, 'CUSTOM')
      assert.strictEqual(err.message, 'Failed to acquire a connection from the pool: Failed to connect to localhost:1433 in 15000ms')
      return true
    })
  })

  it('should leave other acquire errors unchanged', async () => {
    const pool = new BasePool({})
    const failure = new Error('aborted')
    pool.pool = { acquire: () => ({ promise: Promise.reject(failure) }) }
    pool.on('error', () => {})
    await assert.rejects(pool.acquire({}), err => {
      assert.strictEqual(err, failure)
      assert.strictEqual(err.message, 'aborted')
      return true
    })
  })

  it('should leave what the callback throws to the process', async () => {
    const connection = {}
    const pool = new BasePool({})
    pool._acquire = () => Promise.resolve(connection)
    const thrown = new Error('thrown by the callback')
    const calls = []
    const unhandled = nextUnhandledError()

    pool.acquire({}, (...args) => {
      calls.push(args)
      throw thrown
    })

    assert.strictEqual(await unhandled, thrown, 'what the callback throws should reach the process')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepStrictEqual(calls, [[null, connection, pool.config]], 'the callback should be called once, with the connection')
  })
})

describe('pool connect while connected or connecting', () => {
  // the pool connects with plain objects, so it needs no server
  const stubPool = createConnection => {
    const pool = new BasePool({})
    pool._poolCreate = createConnection
    pool._poolValidate = () => true
    pool._poolDestroy = () => Promise.resolve()
    return pool
  }

  it('should resolve with the pool and not connect again when the pool is connected', async () => {
    let probes = 0
    const pool = stubPool(() => {
      probes++
      return Promise.resolve({})
    })
    try {
      await within(pool.connect(), 'connect() should settle')
      assert.strictEqual(await within(pool.connect(), 'connect() should settle'), pool, 'connect() should resolve with the connected pool')
      const args = await within(new Promise(resolve => pool.connect((...args) => resolve(args))), 'connect() should settle')
      assert.strictEqual(args[0], null, 'the connect() callback should get no error')
      assert.strictEqual(args[1], pool, 'the connect() callback should get the connected pool')
      assert.strictEqual(probes, 1, 'connect() should not make a probe connection for a connected pool')
    } finally {
      // a pool that is still connecting refuses to close, and that error would hide the first one
      if (!pool.connecting) await pool.close()
    }
  })

  for (const fails of [false, true]) {
    it(`should give a connect() made while the pool is connecting the ${fails ? 'error' : 'pool'} of the first connect()`, async () => {
      const failure = new Error('Login failed')
      let probes = 0
      let finishProbe
      const pool = stubPool(() => {
        probes++
        return new Promise((resolve, reject) => {
          finishProbe = fails ? () => reject(failure) : () => resolve({})
        })
      })
      try {
        const first = pool.connect()
        const second = pool.connect()
        finishProbe()
        const results = await within(Promise.allSettled([first, second]), 'connect() should settle')
        for (const [i, result] of results.entries()) {
          assert.strictEqual(result.status, fails ? 'rejected' : 'fulfilled', `connect() call ${i + 1} should ${fails ? 'reject' : 'resolve'}`)
          if (fails) {
            assert.strictEqual(result.reason, failure, `connect() call ${i + 1} should reject with the probe error`)
          } else {
            assert.strictEqual(result.value, pool, `connect() call ${i + 1} should resolve with the pool`)
          }
        }
        assert.strictEqual(probes, 1, 'the second connect() should not make another probe connection')
        assert.strictEqual(pool.connected, !fails)
        assert.strictEqual(pool.connecting, false, 'the pool should stop connecting')
      } finally {
        // a pool that is still connecting refuses to close, and that error would hide the first one
        if (!pool.connecting) await pool.close()
      }
    })
  }
})

describe('pool connect while closing', () => {
  // the pool lends plain objects, so it can connect and close without a server
  const connectedPool = () => {
    const pool = new BasePool({})
    pool._poolCreate = () => Promise.resolve({})
    pool._poolValidate = () => true
    pool._poolDestroy = () => Promise.resolve()
    return pool.connect()
  }

  it('should refuse to connect while a close waits for a borrowed connection', async () => {
    const pool = await connectedPool()
    const connection = await pool.acquire({})
    const closing = pool.close()

    await assert.rejects(pool.connect(), { name: 'ConnectionError', code: 'ECLOSING', message: 'Cannot connect a pool while it is closing' },
      'connect() should be refused while the pool is closing')

    // the close finishes once the connection is back, and the pool can then connect again
    pool.release(connection)
    await closing
    await pool.connect()
    assert.strictEqual(pool.connected, true, 'the pool should connect again once its close has finished')
    await pool.close()
  })

  it('should call the connect() callback once with the error while the pool is closing', async () => {
    const pool = await connectedPool()
    const connection = await pool.acquire({})
    const closing = pool.close()
    const calls = []

    await new Promise(resolve => {
      assert.strictEqual(pool.connect(err => {
        calls.push(err)
        resolve()
      }), pool)
    })
    assert.ok(calls[0] instanceof sql.ConnectionError, 'connect() should call back with a ConnectionError while the pool is closing')
    assert.strictEqual(calls[0].code, 'ECLOSING')
    assert.strictEqual(calls[0].message, 'Cannot connect a pool while it is closing')

    // had the refused callback been queued as well, the next connect() would call it again
    pool.release(connection)
    await closing
    await pool.connect()
    assert.strictEqual(calls.length, 1, 'the connect() callback should be called once')
    await pool.close()
  })

  it('should let a POOL_CLOSE subscriber connect the pool again', async () => {
    const dc = require('node:diagnostics_channel')
    const { CHANNELS } = require('../../lib/diagnostics')
    const pool = await connectedPool()
    const sizes = []
    let reconnecting
    const onClose = () => {
      sizes.push(pool.size)
      reconnecting = pool.connect()
      // handled here so that a refusal fails the test below rather than the process
      reconnecting.catch(() => {})
    }
    dc.subscribe(CHANNELS.POOL_CLOSE, onClose)
    try {
      await pool.close()
    } finally {
      dc.unsubscribe(CHANNELS.POOL_CLOSE, onClose)
    }

    assert.deepStrictEqual(sizes, [0], 'a POOL_CLOSE subscriber should see a pool with no connections')
    assert.strictEqual(await reconnecting, pool, 'connect() from a POOL_CLOSE subscriber should resolve to the pool')
    assert.strictEqual(pool.connected, true, 'connect() from a POOL_CLOSE subscriber should connect the pool again')
    await pool.close()
  })

  it('should leave a pool that replaced the one it was closing in place', async () => {
    const tarn = require('tarn')
    const pool = await connectedPool()
    const closingPool = pool.pool
    const connection = await pool.acquire({})
    const closing = pool.close()
    // connect() can no longer replace a pool while it closes, so this stands in for anything that might
    const replacement = new tarn.Pool({
      create: () => Promise.resolve({}),
      destroy: () => Promise.resolve(),
      min: 0,
      max: 1
    })
    pool.pool = replacement
    // back to the pool it was borrowed from, as pool.release() would now give it to the replacement
    closingPool.release(connection)
    await closing

    const borrowed = await pool.acquire({})
    assert.strictEqual(replacement.numUsed(), 1, 'the pool that replaced the closed one should still lend its connections')
    replacement.release(borrowed)
    await replacement.destroy()
  })
})

describe('pool close while an acquire waits', () => {
  // the pool lends plain objects, so it can connect and close without a server
  const connectedPool = config => {
    const pool = new BasePool(config)
    pool._poolCreate = () => Promise.resolve({})
    pool._poolValidate = () => true
    pool._poolDestroy = () => Promise.resolve()
    return pool.connect()
  }

  it('should fail an acquire that waits for a connection before the close completes', async () => {
    const pool = await connectedPool({ pool: { max: 1 } })
    const emitted = []
    pool.on('error', err => emitted.push(err))
    const connection = await pool.acquire({})
    const events = []
    // the acquire is made before the close, and waits for the borrowed connection
    const waiting = pool.acquire({}).then(() => events.push('acquired'), err => {
      events.push('rejected')
      return err
    })
    const closing = pool.close().then(() => events.push('closed'))

    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepStrictEqual(events, [], 'the acquire should wait while the close waits for the borrowed connection')
    pool.release(connection)
    await within(closing, 'the close should finish once the connection is back')
    assert.deepStrictEqual(events, ['rejected', 'closed'], 'the acquire should fail before the close completes')
    assert.deepStrictEqual(emitted, [await waiting], 'the pool should emit the error of the acquire')
  })

  it('should fail an acquire that waits for a connection when it times out, while the close still waits', async () => {
    const tarn = require('tarn')
    const pool = await connectedPool({ pool: { max: 1, acquireTimeoutMillis: 20 } })
    pool.on('error', () => {})
    const connection = await pool.acquire({})
    // the acquire is made before the close, and waits for the borrowed connection
    const waiting = pool.acquire({})
    let closed = false
    const closing = pool.close().then(() => { closed = true })
    try {
      await assert.rejects(within(waiting, 'the acquire should time out'), err => err instanceof tarn.TimeoutError)
      assert.strictEqual(closed, false, 'the close should still wait for the borrowed connection')
    } finally {
      pool.release(connection)
      await within(closing, 'the close should finish once the connection is back')
    }
  })
})

describe('pool close while connecting', () => {
  it('should refuse to close while the pool is connecting', async () => {
    const pool = new BasePool({})
    let created
    pool._poolCreate = () => new Promise(resolve => { created = resolve })
    pool._poolValidate = () => true
    pool._poolDestroy = () => Promise.resolve()
    const connecting = pool.connect()

    await assert.rejects(pool.close(), { name: 'ConnectionError', code: 'ECONNECTING', message: 'Cannot close a pool while it is connecting' },
      'close() should be refused while the pool is connecting')

    created({})
    await connecting
    assert.strictEqual(pool.connected, true, 'the refused close() should leave the pool to connect')
    await pool.close()
  })
})

describe('pool sizes', () => {
  // the pool lends plain objects, so it can connect and close without a server
  const stubbedPool = () => {
    const pool = new BasePool({})
    pool._poolCreate = () => Promise.resolve({})
    pool._poolValidate = () => true
    pool._poolDestroy = () => Promise.resolve()
    return pool
  }
  const counts = pool => ({ size: pool.size, available: pool.available, pending: pool.pending, borrowed: pool.borrowed })
  const none = { size: 0, available: 0, pending: 0, borrowed: 0 }

  it('should report no connections before the pool has connected', () => {
    assert.deepStrictEqual(counts(stubbedPool()), none, 'a pool that has not connected should report no connections')
  })

  it('should count the connections of a connected pool', async () => {
    const pool = await stubbedPool().connect()
    const connection = await pool.acquire({})
    assert.deepStrictEqual(counts(pool), { size: 1, available: 0, pending: 0, borrowed: 1 },
      'a connected pool should count the connection that it has lent')
    pool.release(connection)
    await pool.close()
  })

  it('should report no connections once the pool has closed', async () => {
    const pool = await stubbedPool().connect()
    await pool.close()
    assert.deepStrictEqual(counts(pool), none, 'a closed pool should report no connections')
  })
})

describe('a connection given back marked as failed', () => {
  // a pool whose connections are plain objects, and which notes each close of each one; a
  // close ends when `closed` is called for it
  const stubbedPool = validate => {
    const pool = new BasePool({ pool: { min: 0, max: 1 } })
    pool.closes = new Map()
    pool._poolCreate = () => Promise.resolve({ hasError: false })
    pool._poolValidate = validate || (connection => !connection.hasError)
    pool._poolDestroy = connection => {
      pool.closes.set(connection, (pool.closes.get(connection) || 0) + 1)
      return new Promise(resolve => { connection.closed = resolve })
    }
    return pool
  }
  const connect = async pool => {
    const connecting = pool.connect()
    // the pool closes the connection it makes to try the config before it is ready
    while (!pool.closes.size) await new Promise(resolve => setImmediate(resolve))
    pool.closes.keys().next().value.closed()
    return connecting
  }
  const tick = () => new Promise(resolve => setImmediate(resolve))

  it('should be closed when it is given back, once', async () => {
    const pool = await connect(stubbedPool())
    const connection = await pool.acquire({})
    connection.hasError = true
    pool.release(connection)
    await tick()
    assert.strictEqual(pool.closes.get(connection), 1, 'the connection should be closed when it is given back')

    // the pool finds the connection failed when it next lends one, while it is still closing
    const next = await pool.acquire({})
    assert.notStrictEqual(next, connection, 'the pool should lend another connection')
    connection.closed()
    pool.release(next)
    const closing = pool.close()
    await tick()
    next.closed()
    await closing
    assert.strictEqual(pool.closes.get(connection), 1, 'the connection should be closed once')
  })

  it('should not be lent out again while it is closing, even if the driver finds it valid', async () => {
    const pool = await connect(stubbedPool(() => true))
    const connection = await pool.acquire({})
    connection.hasError = true
    pool.release(connection)

    const next = await pool.acquire({})
    assert.notStrictEqual(next, connection, 'the pool should lend another connection')
    connection.closed()
    pool.release(next)
    const closing = pool.close()
    await tick()
    next.closed()
    await closing
  })

  it('should be lent out again, and not closed, when it is not marked as failed', async () => {
    const pool = await connect(stubbedPool())
    const connection = await pool.acquire({})
    pool.release(connection)
    await tick()
    assert.strictEqual(pool.closes.get(connection), undefined, 'the connection should not be closed when it is given back')

    assert.strictEqual(await pool.acquire({}), connection, 'the pool should lend the same connection again')
    pool.release(connection)
    const closing = pool.close()
    await tick()
    connection.closed()
    await closing
  })
})

describe('transaction failures', () => {
  const Module = require('node:module')
  const { EventEmitter } = require('node:events')
  const TransactionError = require('../../lib/error/transaction-error')
  const RequestError = require('../../lib/error/request-error')

  before(() => { sql.Promise = Promise })

  // a pool that lends `connections` in turn through the pool's own acquire(), and notes the
  // `state` of each one it gets back
  const lend = (state, ...connections) => {
    const pool = new BasePool({})
    pool._connected = true
    pool.lent = 0
    pool.returned = []
    pool._acquire = () => {
      pool.lent++
      return Promise.resolve(connections.shift())
    }
    pool.release = connection => {
      pool.returned.push(state(connection))
      return pool
    }
    return pool
  }

  afterEach(handBackUnhandledErrors)

  const tick = () => new Promise(resolve => setImmediate(resolve))
  // waits until `check` returns true
  const until = async check => { while (!check()) await tick() }

  // asks the transaction for its connection, as a request does
  const acquire = (tx, request) => new Promise((resolve, reject) => {
    tx.acquire(request, (err, connection) => err ? reject(err) : resolve(connection))
  })

  describe('tedious', () => {
    const Transaction = require('../../lib/tedious/transaction')

    // stands in for a tedious connection that begins transactions with `beginTransaction`, and
    // commits and rolls them back as given in `requests`
    const connect = (beginTransaction, requests = {}) => Object.assign(new EventEmitter(), {
      // the TDS version tedious records from the login, which decides how a transaction name
      // is sent
      config: { options: { tdsVersion: '7_4' } },
      hasError: false,
      beginTransaction,
      commitTransaction (callback) { setImmediate(callback) },
      rollbackTransaction (callback) { setImmediate(callback) }
    }, requests)
    const state = connection => ({ hasError: connection.hasError })

    // what tedious throws for an isolation level it does not know, before it sends anything
    const THROWS = () => { throw new RangeError('The value of "isolationLevel" is out of range. It must be >= 0 && <= 5. Received: 99') }
    // the request to begin goes out, and fails
    const TIMES_OUT = callback => setImmediate(callback, Object.assign(new Error('Timeout: Request failed to complete in 300ms'), { code: 'ETIMEOUT' }))
    const BEGINS = callback => setImmediate(callback)

    it('should keep the connection until begin finishes', async () => {
      let finish
      const pool = lend(state, connect(callback => { finish = callback }))
      const tx = new Transaction(pool)
      const pending = tx.begin()
      await assert.rejects(tx.begin(), { code: 'EALREADYBEGUN' }, 'begin() should be refused while begin() runs')
      await assert.rejects(tx.rollback(), { code: 'EREQINPROG' }, 'rollback() should be refused while begin() runs')
      finish()
      await pending
      assert.deepStrictEqual(pool.returned, [], 'the transaction should keep the connection once it has begun')
    })

    it('should refuse other calls with EREQINPROG while begin() waits for its connection', async () => {
      let lendConnection
      const pool = lend(state)
      pool._acquire = () => {
        pool.lent++
        return new Promise(resolve => { lendConnection = resolve })
      }
      const tx = new Transaction(pool)
      const pending = tx.begin()

      await assert.rejects(tx.commit(), { code: 'EREQINPROG' }, 'commit() should be refused while begin() runs')
      await assert.rejects(tx.rollback(), { code: 'EREQINPROG' }, 'rollback() should be refused while begin() runs')
      await assert.rejects(acquire(tx, {}), { code: 'EREQINPROG' }, 'a request should be refused while begin() runs')

      await until(() => lendConnection)
      lendConnection(connect(BEGINS))
      await pending
      await tx.commit()
      assert.deepStrictEqual(pool.returned, [{ hasError: false }], 'the connection should go back to the pool as it was once the transaction commits')
    })

    // the request to commit or roll back fails
    const FAILS = callback => setImmediate(callback, Object.assign(new Error('Connection lost - read ECONNRESET'), { code: 'ESOCKET' }))

    for (const method of ['commit', 'rollback']) {
      it(`should give the connection back marked as failed when the request to ${method} fails`, async () => {
        const connection = connect(BEGINS, { [`${method}Transaction`]: FAILS })
        const pool = lend(state, connection, connect(BEGINS))
        const tx = new Transaction(pool)
        await tx.begin()

        await assert.rejects(tx[method](), err => {
          assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
          assert.strictEqual(err.code, 'ESOCKET', 'the rejection should keep the code of the error tedious called back with')
          return true
        })
        assert.deepStrictEqual(pool.returned, [{ hasError: true }], 'the connection should go back to the pool once, marked as failed')
        assert.strictEqual(connection.listenerCount('rollbackTransaction'), 0, 'the transaction should stop listening to the connection')

        await tx.begin()
        assert.strictEqual(pool.lent, 2, 'the transaction should begin again on another connection')
      })

      it(`should give the connection back as it was when the request to ${method} succeeds`, async () => {
        const connection = connect(BEGINS)
        const pool = lend(state, connection)
        const tx = new Transaction(pool)
        await tx.begin()

        await tx[method]()
        assert.deepStrictEqual(pool.returned, [{ hasError: false }], 'the connection should go back to the pool once, as it was')
        assert.strictEqual(connection.listenerCount('rollbackTransaction'), 0, 'the transaction should stop listening to the connection')
      })

      it(`should refuse other calls until the request to ${method} has its reply`, async () => {
        let reply
        const pool = lend(state, connect(BEGINS, { [`${method}Transaction`]: callback => { reply = callback } }))
        const tx = new Transaction(pool)
        await tx.begin()
        const pending = tx[method]()
        await until(() => reply)

        await assert.rejects(tx.commit(), { code: 'EREQINPROG' }, `commit() should be refused while ${method}() runs`)
        await assert.rejects(tx.rollback(), { code: 'EREQINPROG' }, `rollback() should be refused while ${method}() runs`)
        await assert.rejects(tx.begin(), { code: 'EALREADYBEGUN' }, `begin() should be refused while ${method}() runs`)
        await assert.rejects(acquire(tx, {}), { code: 'EREQINPROG' }, `a request should be refused while ${method}() runs`)
        assert.deepStrictEqual(pool.returned, [], 'the transaction should keep the connection until the reply')

        reply()
        await pending
        assert.deepStrictEqual(pool.returned, [{ hasError: false }], 'the connection should go back to the pool once, as it was')
      })
    }

    it('should give the connection back when tedious throws beginning the transaction', async () => {
      const connection = connect(THROWS)
      const pool = lend(state, connection, connect(BEGINS))
      const tx = new Transaction(pool)

      await assert.rejects(tx.begin(), err => {
        assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
        assert.ok(err.originalError instanceof RangeError, 'the rejection should carry what tedious threw')
        return true
      })
      assert.deepStrictEqual(pool.returned, [{ hasError: false }], 'the connection should go back to the pool once, as it was')
      assert.strictEqual(connection.listenerCount('rollbackTransaction'), 0, 'the transaction should stop listening to the connection')

      await tx.begin()
      assert.strictEqual(pool.lent, 2, 'the transaction should begin again on another connection')
    })

    it('should reject an invalid isolationLevel property with EARGS before it borrows a connection', async () => {
      // tedious takes 0 to mean "keep the level of the session", and undefined to mean the level
      // in its own options, but neither is one of sql.ISOLATION_LEVEL
      for (const level of [0, undefined, null, 99, -1, 2.5, '2', NaN]) {
        const pool = lend(state, connect(BEGINS))
        const tx = new Transaction(pool)
        tx.isolationLevel = level

        await assert.rejects(tx.begin(), { name: 'TransactionError', code: 'EARGS', message: 'Invalid isolation level.' }, `an isolationLevel property of ${String(level)} should be rejected`)
        assert.strictEqual(pool.lent, 0, `the transaction should not borrow a connection for an isolationLevel property of ${String(level)}`)
      }
    })

    it('should begin at the level of the isolationLevel property when begin() is given no level', async () => {
      for (const level of [undefined, null]) {
        const levels = []
        const pool = lend(state, connect((callback, name, isolationLevel) => {
          levels.push(isolationLevel)
          setImmediate(callback)
        }))
        const tx = new Transaction(pool)
        tx.isolationLevel = sql.ISOLATION_LEVEL.SERIALIZABLE

        await tx.begin(level)
        assert.deepStrictEqual(levels, [sql.ISOLATION_LEVEL.SERIALIZABLE], `begin(${String(level)}) should begin at the level of the isolationLevel property`)
      }
    })

    it('should mark the connection as failed when the request to begin fails', async () => {
      const connection = connect(TIMES_OUT)
      const pool = lend(state, connection, connect(BEGINS))
      const tx = new Transaction(pool)

      await assert.rejects(tx.begin(), err => {
        assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
        assert.strictEqual(err.code, 'ETIMEOUT', 'the rejection should keep the code of the error tedious called back with')
        assert.strictEqual(err.originalError.message, 'Timeout: Request failed to complete in 300ms', 'the rejection should carry the error tedious called back with')
        return true
      })
      assert.deepStrictEqual(pool.returned, [{ hasError: true }], 'the connection should be marked as failed')
      assert.strictEqual(connection.listenerCount('rollbackTransaction'), 0, 'the transaction should stop listening to the connection')

      await tx.begin()
      assert.strictEqual(pool.lent, 2, 'the transaction should begin again on another connection')
    })

    for (const [failure, beginTransaction, hasError] of [['throws', THROWS, false], ['calls back with an error', TIMES_OUT, true]]) {
      it(`should call the begin() callback once when tedious ${failure}`, done => {
        const pool = lend(state, connect(beginTransaction))
        const calls = []
        new Transaction(pool).begin(err => {
          calls.push(err)
          setImmediate(() => {
            try {
              assert.strictEqual(calls.length, 1, 'the callback should be called once')
              assert.ok(calls[0] instanceof TransactionError, 'the callback should be given a TransactionError')
              assert.deepStrictEqual(pool.returned, [{ hasError }], 'the connection should be back in the pool by the time of the callback')
              done()
            } catch (err) {
              done(err)
            }
          })
        })
      })
    }

    it('should leave what the begin() callback throws to the process when tedious calls back at once', async () => {
      // as tedious does for a connection that is not logged in
      const pool = lend(state, connect(callback => callback(Object.assign(new Error('Requests can only be made in the LoggedIn state, not the Final state'), { code: 'EINVALIDSTATE' }))))
      const thrown = new Error('thrown by the callback')
      const calls = []
      const unhandled = nextUnhandledError()

      new Transaction(pool).begin(err => {
        calls.push(err)
        throw thrown
      })

      assert.strictEqual(await unhandled, thrown, 'what the callback throws should reach the process')
      await tick()
      assert.strictEqual(calls.length, 1, 'the callback should be called once')
      assert.strictEqual(calls[0].code, 'EINVALIDSTATE', 'the callback should be given the error tedious called back with')
    })
  })

  describe('msnodesqlv8', () => {
    // msnodesqlv8 is a native module that only the Windows CI jobs install, and nothing here
    // reaches into it, so a bare object stands in for it
    const STUB = 'msnodesqlv8-stub'
    const MODULES = ['transaction', 'request', 'connection-pool'].map(name => require.resolve(`../../lib/msnodesqlv8/${name}`))
    let resolveFilename
    let Transaction
    let ConnectionPool

    before(() => {
      resolveFilename = Module._resolveFilename
      Module._resolveFilename = function (request, ...rest) {
        return request === 'msnodesqlv8' ? STUB : resolveFilename.call(this, request, ...rest)
      }
      require.cache[STUB] = { id: STUB, filename: STUB, loaded: true, exports: {} }
      Transaction = require('../../lib/msnodesqlv8/transaction')
      ConnectionPool = require('../../lib/msnodesqlv8/connection-pool')
    })

    after(() => {
      Module._resolveFilename = resolveFilename
      delete require.cache[STUB]
      for (const module of MODULES) delete require.cache[module]
    })

    // stands in for an msnodesqlv8 connection; `play` is given each query it runs, and emits on
    // it what msnodesqlv8 would
    const connect = play => ({
      hasError: false,
      queryRaw () {
        const notify = Object.assign(new EventEmitter(), { isPaused: () => false, cancelQuery () {} })
        setImmediate(play, notify)
        return notify
      }
    })
    const state = connection => ({ hasError: connection.hasError })

    // an error that ends the batch is followed by 'free', not 'done'
    const TIMES_OUT = notify => {
      notify.emit('error', Object.assign(new Error('[Microsoft][ODBC Driver 17 for SQL Server]Query timeout expired'), { code: 0, sqlstate: 'HYT00' }), false)
      setImmediate(() => notify.emit('free'))
    }
    const BEGINS = notify => notify.emit('done')

    it('should give the connection back when the isolation level is invalid', async () => {
      const pool = lend(state, connect(BEGINS), connect(BEGINS))
      const tx = new Transaction(pool)
      tx.isolationLevel = 99

      await assert.rejects(tx.begin(), err => {
        assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
        assert.strictEqual(err.message, 'Invalid isolation level.', 'the rejection should be about the isolation level')
        assert.strictEqual(err.code, 'EARGS', 'the rejection should have a code')
        return true
      })
      assert.strictEqual(pool.returned.length, pool.lent, 'the pool should have back every connection it lent')

      tx.isolationLevel = sql.ISOLATION_LEVEL.READ_COMMITTED
      await tx.begin()
    })

    it('should leave the pool to close the connection when the query to begin fails', async () => {
      const connection = connect(TIMES_OUT)
      const pool = lend(state, connection, connect(BEGINS))
      const tx = new Transaction(pool)

      await assert.rejects(tx.begin(), err => {
        assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
        assert.ok(err.originalError instanceof RequestError, 'the rejection should carry the error the query failed with')
        assert.match(err.message, /Query timeout expired/, 'the rejection should say why the query failed')
        assert.strictEqual(err.code, 'ETIMEOUT', 'the rejection should have the code of a timeout, as on tedious')
        return true
      })
      assert.deepStrictEqual(pool.returned, [{ hasError: true }], 'the connection should go back to the pool once, marked as failed')
      for (const validateConnection of [true, false]) {
        assert.strictEqual(await new ConnectionPool({ validateConnection })._poolValidate(connection), false, `the pool should refuse to lend the connection again (validateConnection: ${validateConnection})`)
      }

      await tx.begin()
      assert.strictEqual(pool.lent, 2, 'the transaction should begin again on another connection')
    })

    for (const [failure, isolationLevel, play] of [['the isolation level is invalid', 99, BEGINS], ['the query to begin fails', sql.ISOLATION_LEVEL.READ_COMMITTED, TIMES_OUT]]) {
      it(`should call the begin() callback once when ${failure}`, done => {
        const pool = lend(state, connect(play))
        const tx = new Transaction(pool)
        tx.isolationLevel = isolationLevel
        const calls = []
        tx.begin(err => {
          calls.push(err)
          setImmediate(() => {
            try {
              assert.strictEqual(calls.length, 1, 'the callback should be called once')
              assert.ok(calls[0] instanceof TransactionError, 'the callback should be given a TransactionError')
              assert.strictEqual(pool.returned.length, pool.lent, 'the pool should have back every connection it lent')
              done()
            } catch (err) {
              done(err)
            }
          })
        })
      })
    }

    // plays each query on the connection with the next of `plays`
    const inTurn = (...plays) => notify => plays.shift()(notify)

    for (const method of ['commit', 'rollback']) {
      it(`should leave the pool to close the connection when the query to ${method} fails`, async () => {
        const pool = lend(state, connect(inTurn(BEGINS, TIMES_OUT)), connect(BEGINS))
        const tx = new Transaction(pool)
        await tx.begin()

        const pending = tx[method]()
        await assert.rejects(tx.rollback(), { code: 'EREQINPROG' }, `rollback() should be refused while ${method}() runs`)
        await assert.rejects(pending, err => {
          assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
          assert.ok(err.originalError instanceof RequestError, 'the rejection should carry the error the query failed with')
          assert.strictEqual(err.code, 'ETIMEOUT', 'the rejection should have the code of a timeout, as on tedious')
          return true
        })
        assert.deepStrictEqual(pool.returned, [{ hasError: true }], 'the connection should go back to the pool once, marked as failed')

        // the query that begins it again borrows the connection from the transaction too
        await tx.begin()
        assert.strictEqual(pool.lent, 2, 'the transaction should begin again on another connection')
      })

      it(`should leave the pool to close the connection when msnodesqlv8 throws running the query to ${method}`, async () => {
        let queries = 0
        const connection = Object.assign(connect(BEGINS), {
          queryRaw () {
            // msnodesqlv8 throws, rather than calls back, for a query on a connection it has closed
            if (++queries === 2) throw new Error('[msnodesqlv8] Connection is closed.')
            return connect(BEGINS).queryRaw()
          }
        })
        const pool = lend(state, connection, connect(BEGINS))
        const tx = new Transaction(pool)
        await tx.begin()

        await assert.rejects(tx[method](), err => {
          assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
          assert.match(err.message, /Connection is closed/, 'the rejection should say why the query failed')
          return true
        })
        assert.deepStrictEqual(pool.returned, [{ hasError: true }], 'the connection should go back to the pool once, marked as failed')

        await tx.begin()
        assert.strictEqual(pool.lent, 2, 'the transaction should begin again on another connection')
      })
    }

    it('should give requests the request timeout of the transaction, and keep the pool one for begin and commit', async () => {
      const Request = require('../../lib/msnodesqlv8/request')
      const timeouts = []
      const connection = Object.assign(connect(BEGINS), {
        queryRaw (options) {
          timeouts.push([options.query_str, options.query_timeout])
          return connect(BEGINS).queryRaw()
        }
      })
      const pool = lend(state, connection)
      pool.config.requestTimeout = 15000
      const tx = new Transaction(pool, { requestTimeout: 2000 })

      await tx.begin()
      await new Request(tx).query('select 1')
      await new Request(tx, { requestTimeout: 3000 }).query('select 2')
      await tx.commit()

      // msnodesqlv8 takes its timeouts in seconds
      assert.deepStrictEqual(timeouts.map(([query, timeout]) => [query.slice(0, 12), timeout]), [
        ['set transact', 15],
        ['select 1', 2],
        ['select 2', 3],
        ['commit tran', 15]
      ], 'only the requests made on the transaction should have its request timeout, unless they give their own')
    })
  })
})

describe('a transaction the server rolls back (tedious)', () => {
  const { EventEmitter } = require('node:events')
  const Transaction = require('../../lib/tedious/transaction')
  const TransactionError = require('../../lib/error/transaction-error')

  before(() => { sql.Promise = Promise })

  const tick = () => new Promise(resolve => setImmediate(resolve))
  // waits until `check` returns true
  const until = async check => { while (!check()) await tick() }

  // stands in for a tedious connection that begins transactions, and notes each request sent
  // on it, which then fails
  const connect = () => Object.assign(new EventEmitter(), {
    // the TDS version tedious records from the login, which decides how a transaction name is
    // sent
    config: { options: { tdsVersion: '7_4' } },
    sent: [],
    beginTransaction (callback) { setImmediate(callback) },
    callProcedure (request) {
      this.sent.push(request.sqlTextOrProcedure)
      setImmediate(() => request.callback(new Error('sent on the connection')))
    }
  })

  // a pool that lends `connections` in turn, and notes each one it gets back
  const lend = (...connections) => {
    const pool = new BasePool({})
    pool._connected = true
    pool.returned = []
    pool._acquire = () => Promise.resolve(connections.shift())
    pool.release = connection => {
      pool.returned.push(connection)
      return pool
    }
    return pool
  }

  const acquire = (tx, request) => new Promise((resolve, reject) => {
    tx.acquire(request, (err, connection, config) => err ? reject(err) : resolve([connection, config]))
  })

  // begins a transaction and has `hold` borrow its connection, then has the server roll the
  // transaction back
  const beginAndAbort = async (pool, hold) => {
    const tx = new Transaction(pool)
    await tx.begin()
    const connection = tx._acquiredConnection
    const holder = await hold(tx)
    connection.emit('rollbackTransaction')
    // the transaction gives the connection back on the next tick
    await tick()
    return { tx, holder, connection }
  }

  // leaves the statement as prepare() does: holding the connection of the transaction
  const prepare = async tx => {
    const ps = new sql.PreparedStatement(tx)
    const [connection, config] = await acquire(tx, ps)
    ps._acquiredConnection = connection
    ps._acquiredConfig = config
    ps._handle = 1
    ps.prepared = true
    return ps
  }

  it('should reject execute() on a statement prepared in it with EABORT, and send nothing', async () => {
    const pool = lend(connect())
    const { holder: ps, connection } = await beginAndAbort(pool, prepare)

    await assert.rejects(ps.execute({}), err => {
      assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
      assert.strictEqual(err.code, 'EABORT')
      return true
    })
    assert.deepStrictEqual(connection.sent, [], 'nothing should be sent on the connection the transaction gave back')
  })

  it('should unprepare a statement prepared in it without sending anything', async () => {
    const pool = lend(connect())
    const { holder: ps, connection } = await beginAndAbort(pool, prepare)

    await ps.unprepare()
    assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
    assert.deepStrictEqual(connection.sent, [], 'nothing should be sent on the connection the transaction gave back')
    assert.deepStrictEqual(pool.returned, [connection], 'the connection should go back to the pool once, when the transaction is rolled back')
    await assert.rejects(ps.execute({}), { code: 'ENOTPREPARED' })
  })

  // has the server roll the transaction back while a statement is prepared in it, then begins
  // the transaction again on the same connection, as a pool of one connection does, and has a
  // request of the new transaction borrow the connection
  const abortAndBeginAgain = async () => {
    const connection = connect()
    const pool = lend(connection, connection)
    const { tx, holder: ps } = await beginAndAbort(pool, prepare)
    await tx.begin()
    const request = tx.request()
    await acquire(tx, request)
    return { pool, tx, ps, request, connection }
  }

  it('should reject execute() on a statement prepared in it with EABORT once it has begun again on the same connection', async () => {
    const { ps, connection } = await abortAndBeginAgain()

    await assert.rejects(ps.execute({}), err => {
      assert.ok(err instanceof TransactionError, `the rejection should be a TransactionError, got ${err.name}`)
      assert.strictEqual(err.code, 'EABORT')
      return true
    })
    assert.deepStrictEqual(connection.sent, [], 'nothing should be sent on the connection of the new transaction')
  })

  it('should unprepare a statement prepared in it once it has begun again on the same connection, and leave the new transaction alone', async () => {
    const { pool, tx, ps, request, connection } = await abortAndBeginAgain()

    await ps.unprepare()
    assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
    assert.deepStrictEqual(connection.sent, [], 'nothing should be sent on the connection of the new transaction')
    assert.strictEqual(tx._acquiredConnection, connection, 'the new transaction should keep its connection')
    assert.strictEqual(tx._activeRequest, request, 'the new transaction should still lend its connection to its own request')
    assert.strictEqual(connection.hasError, undefined, 'the connection should not be marked to be closed')
    assert.deepStrictEqual(pool.returned, [connection], 'the connection should go back to the pool once, when the transaction is rolled back')
  })

  for (const [holder, hold] of [['a request', tx => acquire(tx, tx.request())], ['a prepared statement', prepare]]) {
    it(`should begin again when it was rolled back while ${holder} held its connection`, async () => {
      const second = connect()
      const pool = lend(connect(), second)
      const { tx, connection } = await beginAndAbort(pool, hold)
      // what the request does when it ends
      tx.release(connection)

      await tx.begin()
      const [lent] = await acquire(tx, tx.request())
      assert.strictEqual(lent, second, 'the transaction should lend the connection it has begun again on')
    })
  }

  for (const [method, reply, discarded, events] of [
    // the server has rolled the transaction back, so there is nothing for it to commit
    ['commit', new Error('The COMMIT TRANSACTION request has no corresponding BEGIN TRANSACTION.'), true, [true]],
    ['rollback', undefined, undefined, [false]]
  ]) {
    it(`should keep the connection until the request to ${method} has its reply when the server rolls the transaction back`, async () => {
      const connection = connect()
      let callback
      connection[`${method}Transaction`] = cb => { callback = cb }
      const pool = lend(connection)
      const tx = new Transaction(pool)
      const emitted = []
      tx.on('rollback', aborted => emitted.push(aborted))
      await tx.begin()
      const pending = tx[method]()
      await until(() => callback)

      connection.emit('rollbackTransaction')
      await tick()
      assert.strictEqual(tx._acquiredConnection, connection, 'the transaction should keep the connection until the reply')
      assert.deepStrictEqual(pool.returned, [], 'the connection should not go back to the pool before the reply')

      callback(reply)
      if (reply) await assert.rejects(pending, { name: 'TransactionError' }, `${method}() should fail with the error of the reply`)
      else await pending
      assert.deepStrictEqual(pool.returned, [connection], 'the connection should go back to the pool once, after the reply')
      assert.strictEqual(connection.hasError, discarded, discarded ? 'the connection should be marked as failed' : 'the connection should not be marked as failed')
      assert.deepStrictEqual(emitted, events, 'the transaction should emit rollback once, saying whether the server rolled it back')
    })
  }

  it('should let the pool close while a statement prepared in it is still prepared', async () => {
    const pool = new BasePool({})
    pool._poolCreate = () => Promise.resolve(connect())
    pool._poolValidate = () => true
    pool._poolDestroy = () => Promise.resolve()
    await pool.connect()
    const { holder: ps, connection } = await beginAndAbort(pool, prepare)

    // the transaction has given the connection back, so the close does not wait for the statement
    await within(pool.close(), 'the close should not wait for the statement')
    assert.strictEqual(ps.prepared, true, 'the statement should still be prepared when the close completes')
    await within(ps.unprepare(), 'unprepare() should end')
    assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
    assert.deepStrictEqual(connection.sent, [], 'nothing should be sent on the connection the transaction gave back')
  })
})

describe('prepared statement unprepare failures', () => {
  const { EventEmitter } = require('node:events')

  before(() => { sql.Promise = Promise })

  // a pool that lends `connections` in turn through the pool's own acquire(), and notes whether
  // each one it gets back is marked as failed
  const lend = (...connections) => {
    const pool = new BasePool({})
    pool._connected = true
    pool.returned = []
    pool._acquire = () => Promise.resolve(connections.shift())
    pool.release = connection => {
      pool.returned.push({ hasError: connection.hasError })
      return pool
    }
    return pool
  }

  // stands in for a tedious connection that prepares and executes any statement and ends any
  // transaction, and does what `unprepare` says with the call to sp_unprepare
  const connect = unprepare => Object.assign(new EventEmitter(), {
    // the TDS version tedious records from the login, which decides how a transaction name is
    // sent
    config: { options: { tdsVersion: '7_4' } },
    closed: false,
    hasError: false,
    callProcedure (req) {
      if (req.sqlTextOrProcedure === 'sp_unprepare') return unprepare(req)
      setImmediate(() => {
        req.emit('returnValue', 'handle', 1, {})
        req.callback(null)
      })
    },
    beginTransaction (callback) { setImmediate(callback) },
    commitTransaction (callback) { setImmediate(callback) },
    rollbackTransaction (callback) { setImmediate(callback) },
    cancel () {}
  })

  // once the connection has died, tedious calls back at once, without sending anything
  const DIES = req => req.callback(Object.assign(new Error('Requests can only be made in the LoggedIn state, not the Final state'), { code: 'EINVALIDSTATE' }))
  // the connection lives on, and the statement may still be prepared on it
  const TIMES_OUT = req => setImmediate(() => req.callback(Object.assign(new Error('Timeout: Request failed to complete in 15000ms'), { code: 'ETIMEOUT' })))
  const UNPREPARES = req => setImmediate(() => req.callback(null))

  it('should give the connection back as it was when sp_unprepare succeeds', async () => {
    const pool = lend(connect(UNPREPARES))
    const ps = new sql.PreparedStatement(pool)
    await ps.prepare('select 1')

    await ps.unprepare()
    assert.deepStrictEqual(pool.returned, [{ hasError: false }], 'the connection should go back to the pool once, as it was')
    assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
  })

  for (const [failure, unprepare, code] of [['the connection has died', DIES, 'EINVALIDSTATE'], ['sp_unprepare times out', TIMES_OUT, 'ETIMEOUT']]) {
    it(`should give the connection back, marked as failed, when ${failure}`, async () => {
      const connection = connect(unprepare)
      const pool = lend(connection, connect(UNPREPARES))
      const ps = new sql.PreparedStatement(pool)
      await ps.prepare('select 1')

      await assert.rejects(ps.unprepare(), err => {
        assert.strictEqual(err.code, code, 'the rejection should keep the code of the error tedious called back with')
        return true
      })
      assert.deepStrictEqual(pool.returned, [{ hasError: true }], 'the connection should go back to the pool once, marked as failed')
      assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
      for (const validateConnection of [true, false, 'socket']) {
        assert.strictEqual(await new ConnectionPool({ validateConnection })._poolValidate(connection), false, `the pool should refuse to lend the connection again (validateConnection: ${validateConnection})`)
      }

      await assert.rejects(ps.unprepare(), { code: 'ENOTPREPARED' })
      assert.strictEqual(pool.returned.length, 1, 'the connection should not be given back twice')

      await ps.prepare()
      await ps.unprepare()
      assert.deepStrictEqual(pool.returned, [{ hasError: true }, { hasError: false }], 'the statement should prepare again on another connection')
    })
  }

  it('should call the unprepare() callback once, with the connection back in the pool', done => {
    const pool = lend(connect(DIES))
    const ps = new sql.PreparedStatement(pool)
    const calls = []
    ps.prepare('select 1').then(() => {
      ps.unprepare(err => {
        calls.push(err)
        setImmediate(() => {
          try {
            assert.strictEqual(calls.length, 1, 'the callback should be called once')
            assert.strictEqual(calls[0].code, 'EINVALIDSTATE', 'the callback should be given the error tedious called back with')
            assert.deepStrictEqual(pool.returned, [{ hasError: true }], 'the connection should be back in the pool by the time of the callback')
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    }, done)
  })

  for (const method of ['commit', 'rollback']) {
    it(`should let the transaction ${method} once sp_unprepare fails on its connection`, async () => {
      const pool = lend(connect(TIMES_OUT))
      const tx = new sql.Transaction(pool)
      await tx.begin()
      const ps = new sql.PreparedStatement(tx)
      await ps.prepare('select 1')

      await assert.rejects(ps.unprepare(), { code: 'ETIMEOUT' })
      assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
      assert.deepStrictEqual(pool.returned, [], 'the connection should stay with the transaction')

      await tx[method]()
      assert.deepStrictEqual(pool.returned, [{ hasError: true }], `the transaction should ${method}, and give the connection back marked as failed`)
    })
  }

  // the second call passes the check for a request in progress, as the first has not yet borrowed
  // the connection, and is refused when it tries to
  for (const [outcome, unprepare, code, hasError] of [['succeeds', UNPREPARES, undefined, false], ['fails as the connection has died', DIES, 'EINVALIDSTATE', true], ['times out', TIMES_OUT, 'ETIMEOUT', true]]) {
    it(`should give the connection back once when unprepare() is called twice at once and sp_unprepare ${outcome}`, async () => {
      const pool = lend(connect(unprepare))
      const ps = new sql.PreparedStatement(pool)
      await ps.prepare('select 1')

      const results = await Promise.allSettled([ps.unprepare(), ps.unprepare()])
      assert.deepStrictEqual(results.map(result => result.reason?.code), [code, 'EREQINPROG'], 'the first call should end as sp_unprepare did, and the second should be refused')
      assert.deepStrictEqual(pool.returned, [{ hasError }], 'the connection should go back to the pool once')
      assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
    })
  }

  it('should leave the connection to an execute() that holds it when unprepare() is called at once', async () => {
    const pool = lend(connect(UNPREPARES))
    const ps = new sql.PreparedStatement(pool)
    await ps.prepare('select 1')

    const [executed, unprepared] = await Promise.allSettled([ps.execute({}), ps.unprepare()])
    assert.strictEqual(executed.status, 'fulfilled', 'the execute() should succeed')
    assert.strictEqual(unprepared.reason?.code, 'EREQINPROG', 'the unprepare() should be refused')
    assert.strictEqual(ps.prepared, true, 'the statement should still be prepared')
    assert.deepStrictEqual(pool.returned, [], 'the connection should stay with the statement')

    await ps.unprepare()
    assert.deepStrictEqual(pool.returned, [{ hasError: false }], 'a later unprepare() should give the connection back, as it was')
    assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
  })

  for (const [outcome, unprepare, code, hasError] of [['succeeds', UNPREPARES, undefined, false], ['times out', TIMES_OUT, 'ETIMEOUT', true]]) {
    it(`should keep the transaction waiting for the statement when unprepare() is called twice at once and sp_unprepare ${outcome}`, async () => {
      const waitingFor = []
      const pool = lend(connect(req => setImmediate(() => {
        // the second call has been refused by the time sp_unprepare ends
        waitingFor.push(tx._activeRequest)
        unprepare(req)
      })))
      const tx = new sql.Transaction(pool)
      await tx.begin()
      const ps = new sql.PreparedStatement(tx)
      await ps.prepare('select 1')

      const results = await Promise.allSettled([ps.unprepare(), ps.unprepare()])
      assert.deepStrictEqual(results.map(result => result.reason?.code), [code, 'EREQINPROG'], 'the first call should end as sp_unprepare did, and the second should be refused')
      assert.deepStrictEqual(waitingFor, [ps], 'the transaction should wait for the statement while sp_unprepare runs')
      assert.deepStrictEqual(pool.returned, [], 'the connection should stay with the transaction')

      await tx.commit()
      assert.deepStrictEqual(pool.returned, [{ hasError }], 'the transaction should commit, and give the connection back')
    })
  }

  // the server rolls the transaction back after the first call passes its checks, but before its
  // sp_unprepare request borrows the connection. The second call then unprepares the statement
  // without the connection, so the request of the first call finds no connection to borrow
  it('should change nothing when unprepare() finds no connection because another call has unprepared the statement', async () => {
    const sent = []
    const connection = connect(req => {
      sent.push(req.sqlTextOrProcedure)
      UNPREPARES(req)
    })
    const pool = lend(connection)
    const tx = new sql.Transaction(pool)
    await tx.begin()
    const ps = new sql.PreparedStatement(tx)
    await ps.prepare('select 1')
    const given = []
    const release = tx.release.bind(tx)
    tx.release = held => {
      given.push(held)
      return release(held)
    }

    const first = ps.unprepare()
    connection.emit('rollbackTransaction')
    const second = ps.unprepare()
    const results = await within(Promise.allSettled([first, second]), 'both calls should end')
    assert.deepStrictEqual(results.map(result => result.reason?.code), ['ENOTPREPARED', undefined], 'the first call should be refused with ENOTPREPARED, and the second should succeed')
    assert.ok(results[0].reason instanceof sql.PreparedStatementError, `the rejection should be a PreparedStatementError, got ${results[0].reason?.name}`)
    assert.deepStrictEqual(sent, [], 'sp_unprepare should not be sent')
    assert.deepStrictEqual(given, [], 'the statement should give nothing back to the transaction')
    assert.deepStrictEqual(pool.returned, [{ hasError: false }], 'the transaction should give the connection back to the pool once, as it was')
    assert.strictEqual(connection.hasError, false, 'the connection should not be marked as failed')
    assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
    await assert.rejects(ps.execute({}), { code: 'ENOTPREPARED' })
  })

  it('should give the connection back once, and let the pool close, when unprepare() is called twice as the pool closes', async () => {
    const destroyed = []
    const returned = []
    const pool = new ConnectionPool({ server: 'localhost', validateConnection: false })
    pool._poolCreate = () => Promise.resolve(connect(UNPREPARES))
    pool._poolDestroy = connection => {
      destroyed.push(connection)
      return Promise.resolve()
    }
    await pool.connect()
    const release = pool.release.bind(pool)
    pool.release = connection => {
      returned.push(connection)
      return release(connection)
    }
    const ps = new sql.PreparedStatement(pool)
    await ps.prepare('select 1')
    const connection = ps._acquiredConnection

    const closing = pool.close()
    // whether unprepare() may run while the pool closes decides how each call ends, so only what
    // happens to the connection is checked
    await Promise.allSettled([ps.unprepare(), ps.unprepare()])
    assert.deepStrictEqual(returned, [connection], 'the connection should go back to the pool once')
    assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')

    let timer
    await Promise.race([closing, new Promise((resolve, reject) => {
      timer = setTimeout(reject, 1000, new Error('the pool should close once it has the connection back'))
    })]).finally(() => clearTimeout(timer))
    assert.ok(destroyed.includes(connection), 'the pool should destroy the connection as it closes')
  })

  for (const [failure, unprepare, code] of [['the connection has died', DIES, 'EINVALIDSTATE'], ['sp_unprepare times out', TIMES_OUT, 'ETIMEOUT']]) {
    it(`should give the connection back, marked as failed, and let the pool close, when unprepare() is called as the pool closes and ${failure}`, async () => {
      const destroyed = []
      const returned = []
      const pool = new ConnectionPool({ server: 'localhost', validateConnection: false })
      pool._poolCreate = () => Promise.resolve(connect(unprepare))
      pool._poolDestroy = connection => {
        destroyed.push(connection)
        return Promise.resolve()
      }
      await pool.connect()
      const release = pool.release.bind(pool)
      pool.release = connection => {
        returned.push({ connection, hasError: connection.hasError })
        return release(connection)
      }
      const ps = new sql.PreparedStatement(pool)
      await ps.prepare('select 1')
      const connection = ps._acquiredConnection

      const closing = pool.close()
      try {
        // sp_unprepare runs while the pool closes, so the call ends with the error of sp_unprepare
        await within(assert.rejects(ps.unprepare(), { code }), 'unprepare() should end')
        assert.deepStrictEqual(returned, [{ connection, hasError: true }], 'the connection should go back to the pool once, marked as failed')
        assert.strictEqual(ps.prepared, false, 'the statement should no longer be prepared')
        await within(closing, 'the pool should close once it has the connection back')
        assert.ok(destroyed.includes(connection), 'the pool should destroy the connection as it closes')
      } finally {
        // if the statement still holds the connection, it is given back here, so that the pool can close
        if (ps._acquiredConnection) release(ps._acquiredConnection)
      }
    })
  }
})

describe('msnodesqlv8 connection pool', () => {
  const Module = require('node:module')
  const ConnectionError = require('../../lib/error/connection-error')

  // msnodesqlv8 is a native module that only the Windows CI jobs install, so a bare object
  // stands in for it, and each test gives it the open() that the pool connects with
  const STUB = 'msnodesqlv8-stub'
  const POOL = require.resolve('../../lib/msnodesqlv8/connection-pool')
  const driver = {}
  let resolveFilename
  let ConnectionPool

  before(() => {
    resolveFilename = Module._resolveFilename
    Module._resolveFilename = function (request, ...rest) {
      return request === 'msnodesqlv8' ? STUB : resolveFilename.call(this, request, ...rest)
    }
    require.cache[STUB] = { id: STUB, filename: STUB, loaded: true, exports: driver }
    delete require.cache[POOL]
    ConnectionPool = require(POOL)
  })

  after(() => {
    Module._resolveFilename = resolveFilename
    delete require.cache[STUB]
    delete require.cache[POOL]
    delete driver.open
  })

  // stands in for an msnodesqlv8 connection, and records what the pool calls on it;
  // msnodesqlv8 added setUseNumericString() in 2.4.8
  const connection = ({ numericString }) => {
    const calls = []
    const tds = {
      calls,
      setUseUTC: useUTC => calls.push(['setUseUTC', useUTC]),
      close: callback => {
        calls.push(['close'])
        setImmediate(callback, null)
      }
    }
    if (numericString) {
      tds.setUseNumericString = value => calls.push(['setUseNumericString', value])
    }
    return tds
  }

  // msnodesqlv8 calls back from open() on a later tick
  const opens = tds => {
    driver.open = (cfg, callback) => setImmediate(callback, null, tds)
  }

  it('should refuse to connect with an msnodesqlv8 older than 2.4.8, and close its connection', async () => {
    const tds = connection({ numericString: false })
    opens(tds)
    const pool = new ConnectionPool({ server: 'localhost' })

    await assert.rejects(pool.connect(), err => {
      assert.ok(err instanceof ConnectionError, `the rejection should be a ConnectionError, got ${err.name}`)
      assert.strictEqual(err.code, 'EDRIVER', 'the rejection should have the code for a driver that cannot be used')
      assert.strictEqual(err.message, 'msnodesqlv8 2.4.8 or later is required.', 'the rejection should say which msnodesqlv8 is required')
      return true
    })
    assert.deepStrictEqual(tds.calls, [['close']], 'the pool should close the connection, and call nothing else on it')
    assert.strictEqual(pool.connected, false, 'the pool should be left unconnected')
  })

  it('should ask msnodesqlv8 2.4.8 or later for numbers as strings', async () => {
    const tds = connection({ numericString: true })
    opens(tds)
    const pool = new ConnectionPool({ server: 'localhost', options: { useUTC: false } })

    await pool.connect()
    await pool.close()
    assert.deepStrictEqual(tds.calls, [['setUseNumericString', true], ['setUseUTC', false], ['close']], 'the pool should ask for numbers as strings and set useUTC on the connection, then close it once it has checked it')
  })
})

describe('transaction name', () => {
  const { EventEmitter } = require('events')
  const TediousTransaction = require('../../lib/tedious/transaction')

  // A pool holding one connection whose beginTransaction is supplied by the test.
  const setup = (tdsVersion, beginTransaction) => {
    const connection = new EventEmitter()
    connection.config = { options: { tdsVersion } }
    connection.beginTransaction = beginTransaction
    const pool = {
      connected: true,
      acquired: 0,
      acquire (requester, callback) {
        pool.acquired++
        setImmediate(callback, null, connection, {})
        return pool
      },
      release () {
        return pool
      }
    }
    return pool
  }

  // Uses the callback form, so the result does not depend on whichever promise library is set.
  const begin = tx => new Promise((resolve, reject) => tx.begin(err => err ? reject(err) : resolve()))

  // Begin a transaction with the given name and report what the driver was asked to send.
  const sentName = (tdsVersion, name) => new Promise((resolve, reject) => {
    let sent
    const pool = setup(tdsVersion, (callback, n) => {
      sent = n
      setImmediate(callback, null)
    })
    const tx = new TediousTransaction(pool)
    tx.name = name
    tx.begin(err => err ? reject(err) : resolve(sent))
  })

  it('should send the name as a quoted identifier where the driver builds it into SQL', async () => {
    assert.strictEqual(await sentName('7_1', 'tx'), '[tx]', 'a plain name should be quoted')
    assert.strictEqual(await sentName('7_1', 'x;create table canary(z int)--'),
      '[x;create table canary(z int)--]', 'a name holding SQL should be quoted')
    assert.strictEqual(await sentName('7_1', 'commit'), '[commit]', 'a keyword should be quoted, or it runs as a statement')
    assert.strictEqual(await sentName('7_1', 'a];commit--'), '[a]];commit--]', 'a ] in the name should be doubled')
    assert.strictEqual(await sentName('7_1', ''), '', 'no name should be sent as no name')
    assert.strictEqual(await sentName('7_1', null), '', 'a null name should be sent as no name')
    assert.strictEqual(await sentName('7_1', undefined), '', 'an undefined name should be sent as no name')
  })

  it('should send the name as given where the driver sends it as data', async () => {
    for (const tdsVersion of ['7_2', '7_3_A', '7_3_B', '7_4']) {
      for (const name of ['tx', 'my tx', "x;drop table t;--'", '[x]', '']) {
        assert.strictEqual(await sentName(tdsVersion, name), name, `${JSON.stringify(name)} should be sent unchanged on TDS ${tdsVersion}`)
      }
    }
  })

  it('should send the name it read, so a second read cannot differ', async () => {
    let sent
    const pool = setup('7_1', (callback, n) => {
      sent = n
      setImmediate(callback, null)
    })
    const tx = new TediousTransaction(pool)
    let reads = 0
    Object.defineProperty(tx, 'name', { get () { return ++reads === 1 ? 'safe' : 'x;commit--' } })
    await begin(tx)
    assert.strictEqual(sent, '[safe]', 'the name sent should be the one first read')
  })

  it('should reject with what reading the name throws, without taking a connection', async () => {
    const thrown = new Error('no name')
    const pool = setup('7_4', () => assert.fail('beginTransaction should not be called'))
    const tx = new TediousTransaction(pool)
    Object.defineProperty(tx, 'name', { get () { throw thrown } })
    await assert.rejects(begin(tx), err => err === thrown, 'begin should reject with the error the name threw')
    assert.strictEqual(pool.acquired, 0, 'no connection should have been taken')
  })

  it('should reject a name that is not a string without taking a connection', async () => {
    for (const name of [5, true, ['tx'], { toString () { return 'tx' } }]) {
      const pool = setup('7_4', () => assert.fail('beginTransaction should not be called'))
      const tx = new TediousTransaction(pool)
      tx.name = name
      await assert.rejects(begin(tx), err => err instanceof sql.TransactionError && err.code === 'EINJECT',
        `${JSON.stringify(name)} should be rejected`)
      assert.strictEqual(pool.acquired, 0, 'no connection should have been taken')
    }
  })

  it('should reject a name longer than 32 UTF-16 code units without taking a connection', async () => {
    // 'é' is one code unit, '😀' is two
    for (const name of ['x'.repeat(33), 'é'.repeat(33), '😀'.repeat(16) + 'x', 'x'.repeat(128)]) {
      for (const tdsVersion of ['7_1', '7_4']) {
        const pool = setup(tdsVersion, () => assert.fail('beginTransaction should not be called'))
        const tx = new TediousTransaction(pool)
        tx.name = name
        await assert.rejects(begin(tx), err => err instanceof sql.TransactionError && err.code === 'EINJECT',
          `a name of ${name.length} code units should be rejected on TDS ${tdsVersion}`)
        assert.strictEqual(pool.acquired, 0, 'no connection should have been taken')
      }
    }
  })

  it('should send a name of 32 UTF-16 code units', async () => {
    for (const name of ['x'.repeat(32), '😀'.repeat(16), ']'.repeat(32)]) {
      assert.strictEqual(await sentName('7_4', name), name, `a name of ${name.length} code units should be sent on TDS 7.4`)
      assert.strictEqual(await sentName('7_1', name), `[${name.replace(/]/g, ']]')}]`, `a name of ${name.length} code units should be sent quoted on TDS 7.1`)
    }
  })
})

describe('msnodesqlv8 bulk load table names', () => {
  const Module = require('module')

  // msnodesqlv8's table manager looks a bulk load's table up by writing the name it is given
  // into a query of its own, then builds an INSERT from what it found. The stub stands in for
  // the driver; its table manager records the names it is given and finds `found` for each.
  const STUB = 'msnodesqlv8-stub'
  const REQUEST = require.resolve('../../lib/msnodesqlv8/request')
  let resolveFilename
  let Request

  before(() => {
    resolveFilename = Module._resolveFilename
    Module._resolveFilename = function (request, ...rest) {
      return request === 'msnodesqlv8' ? STUB : resolveFilename.call(this, request, ...rest)
    }
    require.cache[STUB] = { id: STUB, filename: STUB, loaded: true, exports: {} }
    delete require.cache[REQUEST]
    Request = require(REQUEST)
  })

  after(() => {
    Module._resolveFilename = resolveFilename
    delete require.cache[STUB]
    delete require.cache[REQUEST]
  })

  // a column as the table manager reports it, in a table the server found
  const column = (name, catalog = 'db', extra = {}) => Object.assign({ name, table_catalog: catalog, table_schema: 'dbo', table_name: 't' }, extra)

  const setup = (found = [column('a')]) => {
    const bound = []
    const inserted = []
    const queried = []
    const connection = {
      setUseNumericString () {},
      queryRaw (statement, callback) {
        queried.push(statement)
        setImmediate(callback, null)
      },
      tableMgr: () => ({
        bind (name, callback) {
          bound.push(name)
          setImmediate(callback, {
            columns: found,
            insertRows (rows, done) {
              inserted.push(rows)
              setImmediate(done, null)
            }
          })
        }
      })
    }
    const pool = {
      connected: true,
      config: {},
      acquired: 0,
      released: 0,
      acquire (request, callback) {
        this.acquired++
        callback(null, connection, { requestTimeout: 15000 })
      },
      release () { this.released++ }
    }
    return { request: new Request(pool), pool, bound, inserted, queried }
  }

  const table = (name, create = false) => {
    const t = new sql.Table(name)
    t.create = create
    t.columns.add('a', sql.Int, { nullable: true })
    t.rows.add(1)
    return t
  }

  // the callback form, so that a Promise library another test set on `sql` is not used here
  const bulk = (request, t) => new Promise((resolve, reject) => {
    request.bulk(t, (err, result) => err ? reject(err) : resolve(result))
  })

  const rejectsAsInjection = async (bulk, message) => {
    await assert.rejects(bulk, err => {
      assert.ok(err instanceof sql.RequestError, `the rejection should be a RequestError, got ${err}`)
      assert.strictEqual(err.code, 'EINJECT', 'the rejection should carry the identifier error code')
      assert.match(err.message, message, `the rejection should say why, got '${err.message}'`)
      return true
    })
  }

  // Rejected before a connection is borrowed, so neither the table manager nor the server
  // should see the name, even when the table is to be created.
  const rejectsBeforeBorrowing = async (names, message) => {
    for (const name of names) {
      for (const create of [false, true]) {
        const { request, pool, bound, queried } = setup()
        await rejectsAsInjection(bulk(request, table(name, create)), message)
        assert.deepStrictEqual(bound, [], `the table manager should not be given '${name}'`)
        assert.deepStrictEqual(queried, [], `no statement should be sent for '${name}'`)
        assert.strictEqual(pool.acquired, 0, `a connection should not be borrowed for '${name}'`)
      }
    }
  }

  // Rejected once the table manager has found the table, so the connection that was borrowed
  // should go back, and no row should be sent.
  const rejectsAfterLookup = async (found, t, message) => {
    const { request, pool, bound, inserted } = setup(found)
    await rejectsAsInjection(bulk(request, t), message)
    assert.strictEqual(bound.length, 1, `the table manager should be given '${t.path}' to look up`)
    assert.deepStrictEqual(inserted, [], `there should be no INSERT into '${t.path}'`)
    assert.strictEqual(pool.acquired, 1, 'one connection should be borrowed')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  }

  const loads = async (names, found) => {
    for (const [name, expected] of Object.entries(names)) {
      const { request, pool, bound, inserted } = setup(found)
      const result = await bulk(request, table(name))
      assert.deepStrictEqual(bound, [expected], `the table manager should be given '${expected}' for '${name}'`)
      assert.deepStrictEqual(inserted, [[{ a: 1 }]], `the row should be inserted into '${name}'`)
      assert.strictEqual(result.rowsAffected, 1, `the bulk load into '${name}' should report the row`)
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    }
  }

  // names that are looked up today and found, whose bulk loads therefore work
  it('should give the table manager the name it was given before', async () => {
    await loads({
      plain: 'plain',
      'dbo.plain': 'dbo.plain',
      'mydb.dbo.plain': 'mydb.dbo.plain',
      '[mydb].[dbo].[plain]': 'mydb.dbo.plain',
      'notexistingdb.dbo.plain': 'notexistingdb.dbo.plain',
      '#temp': '#temp',
      '##global_temp': '##global_temp',
      '#tëmp_$1': '#tëmp_$1',
      '[with space]': 'with space',
      '[my schema].[dash-name]': 'my schema.dash-name',
      'dbo.[semi;colon]': 'dbo.semi;colon',
      '[dash--dash]': 'dash--dash',
      '[slash/*star*/]': 'slash/*star*/',
      '[close)paren]': 'close)paren',
      '[double"quote]': 'double"quote',
      '[ünï]': 'ünï',
      // a `$` is only replaced by the table manager when a `, ' or & follows it
      'dbo.[cost$]': 'dbo.cost$',
      'dbo.[a$1]': 'dbo.a$1',
      // a doubled quote is read as one by the table manager's lookup
      "[O''Brien]": "O''Brien",
      "[O''Schema].plain": "O''Schema.plain",
      // the table manager splits this on its `.` and looks up table b in schema a
      '[a.b]': 'a.b'
    })
  })

  it('should give the table manager a database name with space around it or in double quotes as before', async () => {
    await loads({
      '"mydb".dbo.plain': '"mydb".dbo.plain',
      '"my db".[dbo].[plain]': '"my db".dbo.plain',
      '[mydb ].dbo.plain': 'mydb .dbo.plain',
      '[ mydb].dbo.plain': ' mydb.dbo.plain',
      '[\tmydb\n].dbo.plain': '\tmydb\n.dbo.plain',
      // the server reads these as space, though JavaScript does not
      '[mydb\u0085].dbo.plain': 'mydb\u0085.dbo.plain',
      '[mydb\u200b].dbo.plain': 'mydb\u200b.dbo.plain',
      '[ "mydb" ].dbo.plain': ' "mydb" .dbo.plain'
    })
  })

  it('should reject a table or schema name that would end the quoted string it is looked up by', async () => {
    await rejectsBeforeBorrowing([
      "[O'Brien]",
      "[O'''Brien]",
      "dbo.[it's]",
      "[it's].plain",
      "mydb.[dbo'].plain"
    ], /quoted string/)
  })

  it('should reject a database name that is neither a bare identifier nor in double quotes', async () => {
    await rejectsBeforeBorrowing([
      '[my db].dbo.plain',
      '[my;db].dbo.plain',
      '[my-db].dbo.plain',
      "[d''b].dbo.plain",
      '[my/*db*/].dbo.plain',
      // NUL is not space to the server
      '[mydb\0].dbo.plain',
      '"mydb.dbo.plain',
      '[mydb"].dbo.plain',
      '[my"d"b].dbo.plain',
      '[""].dbo.plain',
      // a part before the database is held to the same rule, though the table manager drops it
      '[my server.mydb].dbo.plain'
    ], /database name/)
  })

  it('should reject a database name with a quote in it, with space around it or in double quotes', async () => {
    await rejectsBeforeBorrowing([
      "[d'b].dbo.plain",
      "\"my'db\".dbo.plain",
      "\"mydb'\".dbo.plain",
      "[my'db ].dbo.plain",
      "[ 'mydb].dbo.plain"
    ], /database name/)
  })

  it('should reject a temporary table name that is not a bare identifier', async () => {
    await rejectsBeforeBorrowing([
      '[#with space]',
      '[#dash-name]',
      '[#semi;colon]',
      "[#O''Brien]",
      '[#temp ]',
      '[my db].dbo.#temp'
    ], /temporary table/)
  })

  it('should reject a name with a $ that the table manager would replace with part of its query', async () => {
    await rejectsBeforeBorrowing([
      'dbo.[a$&b]',
      'dbo.[a$`b]',
      "dbo.[a$''b]",
      '[a$&b].plain',
      '"my$&db".dbo.plain',
      '"my$`db".dbo.plain'
    ], /replaces/)
  })

  it('should check the path the table manager is given, not the name the table was made with', async () => {
    const { request, pool, bound } = setup()
    const t = table('plain')
    t.path = "[it's]"
    await rejectsAsInjection(bulk(request, t), /quoted string/)
    assert.deepStrictEqual(bound, [], 'the table manager should not be given a path set after the table was made')
    assert.strictEqual(pool.acquired, 0, 'a connection should not be borrowed')
  })

  it('should give the table manager the path that was checked', async () => {
    const { request, pool, bound } = setup()
    const t = table('plain')
    // a path that changes once the connection is borrowed, after it was checked
    Object.defineProperty(t, 'path', {
      get () { return pool.acquired ? "[it's]" : '[plain]' },
      configurable: true
    })
    await bulk(request, t)
    assert.deepStrictEqual(bound, ['plain'], 'the table manager should be given the path as it was checked')
  })

  it('should reject a table in tempdb with a part that is neither bare nor in double quotes, once it is found', async () => {
    // the connection's own database can be tempdb, so a name found there need not say so
    for (const name of ['[with space]', 'tempdb.dbo.[with space]', 'TEMPDB.dbo.[semi;colon]', '[tempdb ].dbo.[a b]', 'tempdb.dbo.[a"b]', '"tempdb".dbo.[""]']) {
      await rejectsAfterLookup([column('a', 'tempdb')], table(name, true), /in tempdb/)
    }
  })

  it('should load a table in tempdb whose parts are bare, have space around them or are in double quotes', async () => {
    await loads({
      '#temp': '#temp',
      'tempdb.dbo.plain': 'tempdb.dbo.plain',
      plain: 'plain',
      '[tempdb ].dbo.plain': 'tempdb .dbo.plain',
      '"tempdb".dbo.plain': '"tempdb".dbo.plain',
      'tempdb.dbo."plain table"': 'tempdb.dbo."plain table"',
      'dbo."plain table"': 'dbo."plain table"'
    }, [column('a', 'tempdb')])
  })

  it('should reject a table whose name, as the server reports it, contains a ]', async () => {
    // the table manager writes the names it found as `[database].[schema].[table]`
    for (const key of ['table_catalog', 'table_schema', 'table_name']) {
      await rejectsAfterLookup([column('a', 'db', { [key]: 'x]y' }), column('b')], table('plain'), /Invalid table name '[^']*x\]y/)
    }
  })

  it('should load a table in tempdb by the name it was given, whatever the server reports its name as', async () => {
    // the table manager writes a table in tempdb as the name it was given, not the name it found
    await loads({ '#temp': '#temp' }, [column('a', 'tempdb', { table_schema: 'x]y', table_name: '#temp]' })])
  })

  it('should reject a table with a column the driver would write with a ] in its name', async () => {
    // node-mssql creates `a]]b` as the column `a]b`, which the driver then writes as `[a]b]`
    const t = table('plain', true)
    t.columns.add('a]]b', sql.Int, { nullable: true })
    t.rows[0].push(2)
    await rejectsAfterLookup([column('a'), column('a]b')], t, /Invalid column name 'a\]b'/)
  })

  it('should load a table whose only column with a ] in its name is one the driver does not write', async () => {
    const readOnly = [
      column('i]d', 'db', { is_identity: true }),
      column('c]c', 'db', { isReadOnly: () => true })
    ]
    await loads({ plain: 'plain' }, [column('a'), ...readOnly])
  })

  it('should reject a path set by hand that is not a qualified name, before borrowing, when the table is to be created', async () => {
    for (const path of ['[t];x', 'dbo.t x']) {
      const { request, pool, bound, queried } = setup()
      const t = table('dbo.t', true)
      t.path = path
      await rejectsAsInjection(bulk(request, t), /Invalid table name/)
      assert.deepStrictEqual(bound, [], `the table manager should not be given ${JSON.stringify(path)}`)
      assert.deepStrictEqual(queried, [], `no statement should be sent for ${JSON.stringify(path)}`)
      assert.strictEqual(pool.acquired, 0, `a connection should not be borrowed for ${JSON.stringify(path)}`)
    }
  })

  it('should give the table manager a path set by hand as before when the table is not to be created', async () => {
    const { request, bound, inserted } = setup()
    const t = table('dbo.t')
    t.path = 'dbo.my table'
    await bulk(request, t)
    assert.deepStrictEqual(bound, ['dbo.my table'], 'the table manager should be given the path it was given before')
    assert.deepStrictEqual(inserted, [[{ a: 1 }]], 'the row should be inserted')
  })
})

describe('tedious bulk load table path', () => {
  const TediousRequest = require('../../lib/tedious/request')
  const { EventEmitter } = require('events')

  // tedious writes the table's path as it is into `insert bulk`. The connection stands in for
  // tedious and records the path it is given.
  const setup = () => {
    const paths = []
    const batches = []
    const connection = Object.assign(new EventEmitter(), {
      cancel () {},
      newBulkLoad (path, options, done) {
        paths.push(path)
        return { addColumn () {}, done }
      },
      execBulkLoad (bulk, rows) {
        setImmediate(bulk.done, null, rows.length)
      },
      execSqlBatch (req) {
        batches.push(req.sqlTextOrProcedure)
        setImmediate(() => req.callback(null))
      }
    })
    const pool = {
      connected: true,
      config: {},
      acquired: 0,
      released: 0,
      acquire (request, callback) {
        this.acquired++
        callback(null, connection, {})
      },
      release () { this.released++ }
    }
    return { request: new TediousRequest(pool), pool, paths, batches }
  }

  const table = (path, create = false) => {
    const t = new sql.Table('dbo.t')
    if (path !== undefined) t.path = path
    t.create = create
    t.columns.add('a', sql.Int, { nullable: true })
    t.rows.add(1)
    return t
  }

  // the callback form, so that a Promise library another test set on `sql` is not used here
  const bulk = (request, t) => new Promise((resolve, reject) => {
    request.bulk(t, (err, result) => err ? reject(err) : resolve(result))
  })

  it('should reject a path that is not a qualified name before borrowing a connection', async () => {
    for (const path of ['[t];x', 'dbo.t x', '[a]b]']) {
      for (const create of [false, true]) {
        const { request, pool, paths, batches } = setup()
        await assert.rejects(bulk(request, table(path, create)), err => err instanceof sql.RequestError && err.code === 'EINJECT',
          `the path ${JSON.stringify(path)} should be rejected with EINJECT`)
        assert.strictEqual(pool.acquired, 0, `a connection should not be borrowed for ${JSON.stringify(path)}`)
        assert.deepStrictEqual(paths, [], `tedious should not be given ${JSON.stringify(path)}`)
        assert.deepStrictEqual(batches, [], `no statement should be sent for ${JSON.stringify(path)}`)
      }
    }
  })

  it('should give tedious the path the table was built with', async () => {
    for (const create of [false, true]) {
      const { request, pool, paths } = setup()
      const result = await bulk(request, table(undefined, create))
      assert.deepStrictEqual(paths, ['[dbo].[t]'], 'tedious should be given the path as it was built')
      assert.strictEqual(result.rowsAffected, 1, 'the bulk load should report the row')
      assert.strictEqual(pool.released, 1, 'the connection should be released once')
    }
  })

  it('should look the table up by the path as a string, not by a replace() of its own', async () => {
    const { request, batches } = setup()
    const path = { toString: () => '[dbo].[t]', trim: () => '[dbo].[t]', replace: () => 'REPLACED' }
    await bulk(request, table(path, true))
    assert.strictEqual(batches.length, 1, 'one create statement should be sent')
    assert.ok(batches[0].startsWith("if object_id('[dbo].[t]') is null create table [dbo].[t] "), `the create statement should look the table up by its path, got ${batches[0]}`)
    assert.ok(!batches[0].includes('REPLACED'), 'the path\'s own replace() should not be used')
  })

  it('should look the table up by the path it creates, with the space around it removed', async () => {
    const { request, batches, paths } = setup()
    await bulk(request, table(' [dbo].[t] ', true))
    assert.ok(batches[0].startsWith("if object_id('[dbo].[t]') is null create table [dbo].[t] "), `the table looked up should be the one created, got ${batches[0]}`)
    assert.deepStrictEqual(paths, ['[dbo].[t]'], 'tedious should be given the path without the space around it')
  })

  it('should refuse a column type that tedious has no type for, before borrowing a connection', async () => {
    for (const create of [false, true]) {
      const { request, pool, paths, batches } = setup()
      const t = table(undefined, create)
      t.columns[0].type = { declaration: 'int' }
      await assert.rejects(bulk(request, t), err => err instanceof sql.RequestError && /cannot bulk load/.test(err.message),
        'a column type tedious cannot bulk load should be refused')
      assert.strictEqual(pool.acquired, 0, 'a connection should not be borrowed')
      assert.deepStrictEqual(paths, [], 'tedious should not be given the table')
      assert.deepStrictEqual(batches, [], 'no statement should be sent')
    }
  })

  it('should bulk load a column whose type is a tedious type given directly', async () => {
    const { request, paths } = setup()
    const t = table()
    t.columns[0].type = require('tedious').TYPES.Int
    const result = await bulk(request, t)
    assert.deepStrictEqual(paths, ['[dbo].[t]'], 'tedious should be given the table')
    assert.strictEqual(result.rowsAffected, 1, 'the bulk load should report the row')
  })

  it('should refuse a column type that changes after it was checked, and release the connection', async () => {
    const { request, pool, paths } = setup()
    const t = table()
    let reads = 0
    Object.defineProperty(t.columns[0], 'type', { get () { return ++reads <= 2 ? sql.Int().type : { declaration: 'int' } } })
    await assert.rejects(bulk(request, t), err => /cannot bulk load/.test(err.message), 'a column type that changed should be refused where tedious is given it')
    assert.deepStrictEqual(paths, ['[dbo].[t]'], 'the bulk load should have been started')
    assert.strictEqual(pool.released, 1, 'the connection should be released once')
  })

  it('should give tedious the path it checked, so a later read cannot differ', async () => {
    const { request, paths } = setup()
    const t = table()
    let reads = 0
    Object.defineProperty(t, 'path', { get () { return ++reads === 1 ? '[dbo].[t]' : '[t];x' } })
    await assert.rejects(bulk(request, t), err => err.code === 'EINJECT', 'a path that changes after it was checked should be rejected where it is written')
    assert.deepStrictEqual(paths, [], 'tedious should not be given the changed path')
  })
})

describe('datatypes.cast Date formatting', () => {
  const TediousRequest = require('../../lib/tedious/request')
  const { EventEmitter } = require('node:events')

  const utcDate = (iso, nanosecondDelta) => {
    const d = new Date(iso)
    if (nanosecondDelta !== undefined) d.nanosecondDelta = nanosecondDelta
    return d
  }

  it('should format sub-microsecond nanosecondDelta without scientific notation', () => {
    for (let k = 1; k <= 9; k++) {
      const d = utcDate('2026-01-01T00:00:00.000Z', k / 1e7)
      assert.strictEqual(
        cast(d, sql.TYPES.DateTime2, { scale: 7 }),
        `N'2026-01-01 00:00:00.000000${k}'`,
        `100ns step ${k} should not emit scientific notation`
      )
    }

    // Smaller scales must also never emit e- / e-7
    const d1 = utcDate('2026-01-01T00:00:00.000Z', 0.0000001)
    for (let scale = 0; scale <= 6; scale++) {
      assert.strictEqual(
        cast(d1, sql.TYPES.DateTime2, { scale }),
        "N'2026-01-01 00:00:00'",
        `scale ${scale} with 100ns delta should emit no scientific notation`
      )
    }
  })

  it('should preserve exact 100ns precision despite IEEE-754 addition drift', () => {
    assert.strictEqual(
      cast(utcDate('2026-01-01T00:00:00.001Z', 0.0002532), sql.TYPES.DateTime2, { scale: 7 }),
      "N'2026-01-01 00:00:00.0012532'"
    )
    assert.strictEqual(
      cast(utcDate('2026-01-01T00:00:00.001Z', 0.0006), sql.TYPES.DateTime2, { scale: 4 }),
      "N'2026-01-01 00:00:00.0016'"
    )
    assert.strictEqual(
      cast(utcDate('2026-01-01T00:00:00.001Z', 0.00028), sql.TYPES.DateTime2, { scale: 5 }),
      "N'2026-01-01 00:00:00.00128'"
    )
    assert.strictEqual(
      cast(utcDate('2026-01-01T00:00:00.001Z', 0.00028), sql.TYPES.DateTime2, { scale: 6 }),
      "N'2026-01-01 00:00:00.00128'"
    )
    assert.strictEqual(
      cast(utcDate('2026-12-31T23:59:59.999Z', 0.0009999), sql.TYPES.DateTime2, { scale: 7 }),
      "N'2026-12-31 23:59:59.9999999'"
    )
  })

  it('should handle scale options, missing options, and trailing zeros cleanly', () => {
    // Plain Date values keep at most 3 fractional digits so legacy datetime / smalldatetime accept them
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.000Z'), sql.TYPES.DateTime, {}), "N'2026-01-01T00:00:00'")
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.000Z', 0), sql.TYPES.DateTime2, { scale: 7 }), "N'2026-01-01 00:00:00'")
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.100Z'), sql.TYPES.DateTime, {}), "N'2026-01-01T00:00:00.1'")
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.005Z'), sql.TYPES.DateTime, {}), "N'2026-01-01T00:00:00.005'")
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.123Z'), sql.TYPES.DateTime, {}), "N'2026-01-01T00:00:00.123'")

    // Explicit scale 0 omits fractional part and dot, and rounds the fraction into the seconds
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.999Z', 0.0009999), sql.TYPES.DateTime2, { scale: 0 }), "N'2026-01-01 00:00:01'")

    // Rounds to explicit scale without trailing zeros
    const d = utcDate('2026-01-01T00:00:00.120Z', 0.0004567)
    assert.strictEqual(cast(d, sql.TYPES.DateTime2, { scale: 3 }), "N'2026-01-01 00:00:00.12'")
    assert.strictEqual(cast(d, sql.TYPES.DateTime2, { scale: 4 }), "N'2026-01-01 00:00:00.1205'")
    assert.strictEqual(cast(d, sql.TYPES.DateTime2, { scale: '3' }), "N'2026-01-01 00:00:00.12'")
    assert.strictEqual(cast(d, sql.TYPES.DateTime2, { scale: 3n }), "N'2026-01-01 00:00:00.12'")
    assert.strictEqual(cast(d, sql.TYPES.DateTime2, { scale: 9 }), "N'2026-01-01 00:00:00.1204567'")

    // Omitted or null options default to scale 7; negative / NaN scale omits fractional part
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.000Z', 0.0000001), sql.TYPES.DateTime2), "N'2026-01-01 00:00:00.0000001'")
    assert.strictEqual(cast(utcDate('2026-01-01T00:00:00.000Z', 0.0000001), sql.TYPES.DateTime2, null), "N'2026-01-01 00:00:00.0000001'")
    assert.strictEqual(cast(d, sql.TYPES.DateTime2, { scale: -1 }), "N'2026-01-01 00:00:00'")
    assert.strictEqual(cast(d, sql.TYPES.DateTime2, { scale: NaN }), "N'2026-01-01 00:00:00'")
  })

  it('should zero-pad years below 1000 to four digits and pad multi-digit fractional fields', () => {
    assert.strictEqual(cast(utcDate('0001-01-01T00:00:00.000Z'), sql.TYPES.DateTime2, { scale: 7 }), "N'0001-01-01 00:00:00'")
    assert.strictEqual(cast(utcDate('0042-05-06T07:08:09.000Z', 0.0001), sql.TYPES.DateTime2, { scale: 7 }), "N'0042-05-06 07:08:09.0001'")
    assert.strictEqual(cast(utcDate('0999-12-31T23:59:59.000Z', 0.000001), sql.TYPES.DateTime2, { scale: 7 }), "N'0999-12-31 23:59:59.000001'")
  })

  it('should carry into the next or previous second consistently across scales without mutating Date', () => {
    const forwardYear = utcDate('2026-12-31T23:59:59.999Z', 0.00099996)
    const forwardYearMs = forwardYear.getTime()
    assert.strictEqual(cast(forwardYear, sql.TYPES.DateTime2, { scale: 7 }), "N'2027-01-01 00:00:00'")
    assert.strictEqual(cast(forwardYear, sql.TYPES.DateTime2, { scale: 0 }), "N'2027-01-01 00:00:00'")
    assert.strictEqual(forwardYear.getTime(), forwardYearMs)
    assert.strictEqual(forwardYear.nanosecondDelta, 0.00099996)

    const forwardMinute = utcDate('2026-01-01T00:00:59.999Z', 0.0010001)
    assert.strictEqual(cast(forwardMinute, sql.TYPES.DateTime2, { scale: 7 }), "N'2026-01-01 00:01:00.0000001'")
    assert.strictEqual(cast(forwardMinute, sql.TYPES.DateTime2, { scale: 0 }), "N'2026-01-01 00:01:00'")

    // Negative nanosecondDelta: intra-second and backward across year boundary
    assert.strictEqual(
      cast(utcDate('2026-01-01T00:00:00.500Z', -0.0005), sql.TYPES.DateTime2, { scale: 7 }),
      "N'2026-01-01 00:00:00.4995'"
    )
    const backwardYear = utcDate('2026-01-01T00:00:00.000Z', -0.0005)
    const backwardYearMs = backwardYear.getTime()
    assert.strictEqual(cast(backwardYear, sql.TYPES.DateTime2, { scale: 7 }), "N'2025-12-31 23:59:59.9995'")
    // half a millisecond rounds to the whole second at scale 0, so the year does not change
    assert.strictEqual(cast(backwardYear, sql.TYPES.DateTime2, { scale: 0 }), "N'2026-01-01 00:00:00'")
    assert.strictEqual(backwardYear.getTime(), backwardYearMs)
    assert.strictEqual(backwardYear.nanosecondDelta, -0.0005)
  })

  it('should write datetime and smalldatetime in the ISO 8601 form, which every DATEFORMAT reads in the same way', () => {
    const value = utcDate('2026-01-02T10:00:00.123Z')
    assert.strictEqual(cast(value, sql.TYPES.DateTime, {}), "N'2026-01-02T10:00:00.123'", 'a dmy session should read the datetime as 2 January, not 1 February')
    assert.strictEqual(cast(value, sql.TYPES.SmallDateTime, {}), "N'2026-01-02T10:00:00'", 'a dmy session should read the smalldatetime as 2 January, not 1 February')
  })

  it('should ignore non-finite or non-numeric nanosecondDelta', () => {
    for (const badDelta of [NaN, Infinity, -Infinity, 'abc']) {
      assert.strictEqual(
        cast(utcDate('2026-01-01T00:00:00.123Z', badDelta), sql.TYPES.DateTime2, { scale: 7 }),
        "N'2026-01-01 00:00:00.123'",
        `bad nanosecondDelta (${String(badDelta)}) should preserve valid milliseconds`
      )
    }
  })

  it('should assign each Date parameter its literal in tedious batch() statements', async () => {
    const batches = []
    const connection = Object.assign(new EventEmitter(), {
      cancel () {},
      execSqlBatch (req) {
        batches.push(req.sqlTextOrProcedure)
        setImmediate(() => req.callback(null))
      }
    })
    const pool = {
      connected: true,
      config: {},
      acquire (request, callback) { callback(null, connection, {}) },
      release () {}
    }
    // tedious keeps the resolved connection options here
    connection.config = { options: { useUTC: true } }

    const req = new TediousRequest(pool)
    req.input('d1', sql.DateTime2, utcDate('2026-01-01T00:00:00.000Z', 0.0000001))
    req.input('d2', sql.DateTime2(7), utcDate('2026-01-01T00:00:00.001Z', 0.0002532))
    req.input('d3', sql.DateTime2(0), utcDate('2026-01-01T00:00:00.999Z', 0.0009999))
    req.input('d4', sql.DateTime, utcDate('2026-01-01T00:00:00.123Z'))
    req.input('d5', sql.DateTime2, utcDate('0500-06-15T12:00:00.000Z'))

    await new Promise((resolve, reject) => {
      req.batch('select @d1, @d2, @d3, @d4, @d5', (err, result) => err ? reject(err) : resolve(result))
    })

    assert.strictEqual(batches.length, 1, 'the request should send one batch')
    for (const assign of [
      "@d1 = N'2026-01-01 00:00:00.0000001'",
      "@d2 = N'2026-01-01 00:00:00.0012532'",
      "@d3 = N'2026-01-01 00:00:01'",
      "@d4 = N'2026-01-01T00:00:00.123'",
      "@d5 = N'0500-06-15 12:00:00'"
    ]) {
      assert.ok(batches[0].includes(assign), `the batch should contain ${assign}, got: ${batches[0]}`)
    }
  })
})

describe('tedious batch() Date parameters match query()', () => {
  const TediousRequest = require('../../lib/tedious/request')
  const { EventEmitter } = require('node:events')

  const at = (value, nanosecondDelta) => {
    const date = new Date(value)
    if (nanosecondDelta !== undefined) date.nanosecondDelta = nanosecondDelta
    return date
  }

  // Sends one batch() through a stub connection with the given tedious options, and returns
  // the SQL text that tedious would send.
  const batchText = async (useUTC, inputs) => {
    const batches = []
    const connection = Object.assign(new EventEmitter(), {
      config: { options: { useUTC } },
      cancel () {},
      execSqlBatch (req) {
        batches.push(req.sqlTextOrProcedure)
        setImmediate(() => req.callback(null))
      }
    })
    const pool = {
      connected: true,
      config: {},
      acquire (request, callback) { callback(null, connection, {}) },
      release () {}
    }

    const req = new TediousRequest(pool)
    for (const [name, type, value] of inputs) req.input(name, type, value)
    await req.batch('select 1')
    return batches[0]
  }

  // The local fields only differ from the UTC fields away from UTC. New York is west of UTC.
  let restoreTimeZone
  before(function () {
    restoreTimeZone = useTimeZone('America/New_York')
    if (new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset() !== 300) {
      this.skip()
    }
  })

  after(() => restoreTimeZone())

  it('should write the local date and time when useUTC is false', () => {
    const noon = new Date(2026, 0, 1, 12)
    assert.strictEqual(cast(noon, sql.TYPES.DateTime2, { scale: 0, useUTC: false }), "N'2026-01-01 12:00:00'")
    assert.strictEqual(cast(noon, sql.TYPES.DateTime2, { scale: 0, useUTC: true }), "N'2026-01-01 17:00:00'")
    assert.strictEqual(cast(noon, sql.TYPES.DateTime2, { scale: 0 }), "N'2026-01-01 17:00:00'", 'useUTC should default to true as in tedious')
    assert.strictEqual(cast(noon, sql.TYPES.DateTime, { useUTC: false }), "N'2026-01-01T12:00:00'")
    assert.strictEqual(cast(noon, sql.TYPES.SmallDateTime, { useUTC: false }), "N'2026-01-01T12:00:00'")
    assert.strictEqual(cast(noon, sql.TYPES.Time, { scale: 0, useUTC: false }), "N'2026-01-01 12:00:00'")

    const lateEvening = at('2026-01-02T03:30:00Z')
    assert.strictEqual(cast(lateEvening, sql.TYPES.Date, { useUTC: false }), "N'2026-01-01'")
    assert.strictEqual(cast(lateEvening, sql.TYPES.Date, { useUTC: true }), "N'2026-01-02'")

    const local = new Date(2026, 5, 15, 8, 30)
    local.setFullYear(50)
    assert.strictEqual(cast(local, sql.TYPES.DateTime2, { scale: 0, useUTC: false }), "N'0050-06-15 08:30:00'", 'a local year below 100 should not become 19xx')
  })

  it('should write a datetimeoffset with the local offset whatever useUTC is, as tedious does', () => {
    const summer = at('2026-06-01T10:00:00.123Z')
    assert.strictEqual(cast(summer, sql.TYPES.DateTimeOffset, { scale: 7, useUTC: false }), "N'2026-06-01 06:00:00.123 -04:00'")
    assert.strictEqual(cast(summer, sql.TYPES.DateTimeOffset, { scale: 7, useUTC: true }), "N'2026-06-01 06:00:00.123 -04:00'")
    assert.strictEqual(cast(at('2026-01-01T03:00:00Z'), sql.TYPES.DateTimeOffset, { scale: 0 }), "N'2025-12-31 22:00:00 -05:00'", 'the offset should be the one at that instant')

    process.env.TZ = 'Asia/Kolkata'
    try {
      assert.strictEqual(cast(summer, sql.TYPES.DateTimeOffset, { scale: 3 }), "N'2026-06-01 15:30:00.123 +05:30'", 'an offset east of UTC should have a + sign and its minutes')
    } finally {
      process.env.TZ = 'America/New_York'
    }
  })

  it('should round the fraction to the declared scale', () => {
    assert.strictEqual(cast(at('2026-01-01T00:00:00.001Z', 0.0009), sql.TYPES.DateTime2, { scale: 3 }), "N'2026-01-01 00:00:00.002'")
    assert.strictEqual(cast(at('2026-01-01T00:00:00.900Z'), sql.TYPES.DateTime2, { scale: 0 }), "N'2026-01-01 00:00:01'")
    assert.strictEqual(cast(at('2026-01-01T00:00:00.400Z'), sql.TYPES.DateTime2, { scale: 0 }), "N'2026-01-01 00:00:00'")
    assert.strictEqual(cast(at('2026-01-01T00:00:00.000Z', 0.0005), sql.TYPES.DateTime2, { scale: 3 }), "N'2026-01-01 00:00:00.001'", 'a half step should round up as Math.round does in tedious')
    assert.strictEqual(cast(at('2026-01-01T00:00:00.123Z', 0.00045), sql.TYPES.DateTimeOffset, { scale: 4 }), "N'2025-12-31 19:00:00.1235 -05:00'")
    assert.strictEqual(cast(at('2026-01-01T10:00:00.600Z'), sql.TYPES.Time, { scale: 0 }), "N'2026-01-01 10:00:01'")
    assert.strictEqual(cast(at('2026-12-31T23:59:59.500Z'), sql.TYPES.DateTime2, { scale: 0 }), "N'2027-01-01 00:00:00'", 'rounding should carry into the next year')
  })

  it('should keep at most 3 fractional digits for datetime and drop the seconds of smalldatetime', () => {
    const value = at('2026-01-01T10:00:45.123Z', 0.0004567)
    assert.strictEqual(cast(value, sql.TYPES.DateTime, {}), "N'2026-01-01T10:00:45.123'", 'datetime should ignore nanosecondDelta as tedious does')
    assert.strictEqual(cast(at('2026-01-01T23:59:59.999Z'), sql.TYPES.DateTime, {}), "N'2026-01-01T23:59:59.999'", 'the server should round datetime to 1/300 second as tedious does')
    assert.strictEqual(cast(value, sql.TYPES.SmallDateTime, {}), "N'2026-01-01T10:00:00'", 'smalldatetime should drop the seconds as tedious does')
  })

  it('should write only the date for date, so the time cannot move it to another day', () => {
    assert.strictEqual(cast(at('2026-01-01T23:59:59.999Z', 0.001), sql.TYPES.Date, {}), "N'2026-01-01'")
    assert.strictEqual(cast(at('2026-01-01T00:00:00.000Z', -0.0005), sql.TYPES.Date, {}), "N'2026-01-01'")
  })

  it('should write the literals with the useUTC option of the connection', async () => {
    const noon = new Date(2026, 0, 1, 12)

    const utc = await batchText(true, [['noon', sql.DateTime2(0), noon], ['day', sql.Date, noon]])
    assert.ok(utc.includes("@noon = N'2026-01-01 17:00:00'"), `the batch should use UTC fields, got: ${utc}`)
    assert.ok(utc.includes("@day = N'2026-01-01'"), `the batch should write only the date, got: ${utc}`)

    const local = await batchText(false, [['noon', sql.DateTime2(0), noon]])
    assert.ok(local.includes("@noon = N'2026-01-01 12:00:00'"), `the batch should use local fields, got: ${local}`)
  })
})

describe('a tedious connection to a server that breaks the protocol', () => {
  const net = require('node:net')
  const { inspect } = require('node:util')
  const vm = require('node:vm')
  const tds = require('tedious')

  const isTedious19 = () => {
    try {
      return require('tedious/package.json').version.startsWith('19.')
    } catch {
      // every 19.x lets its package.json be read, so this is a later version
      return false
    }
  }

  const itWithTedious19 = isTedious19() ? it : it.skip

  const PRELOGIN = 0x12
  const LOGIN7 = 0x10
  const ATTENTION = 0x06
  const ENCRYPT_OFF = 0
  const ENCRYPT_NOT_SUP = 2

  const ucs2 = text => Buffer.from(text, 'ucs2')
  // a status of 1 ends the message, and a status of 0 promises more of it
  const packet = (data, status = 1) => {
    const header = Buffer.from([4, status, 0, 0, 0, 0, 0, 0])
    header.writeUInt16BE(header.length + data.length, 2)
    return Buffer.concat([header, data])
  }
  // a token whose data follows its length
  const token = (type, ...data) => {
    const body = Buffer.concat(data)
    const header = Buffer.from([type, 0, 0])
    header.writeUInt16LE(body.length, 1)
    return Buffer.concat([header, body])
  }
  const loginAck = token(0xAD, Buffer.from([0, 0x74, 0, 0, 4, 4]), ucs2('mock'), Buffer.from([0, 0, 0, 0]))
  const done = Buffer.concat([Buffer.from([0xFD]), Buffer.alloc(12)])
  const info = token(0xAB, Buffer.from([0, 0, 0, 0, 1, 0, 4, 0]), ucs2('wait'), Buffer.alloc(6))
  const packetSize = size => token(0xE3, Buffer.from([4, size.length]), ucs2(size), Buffer.from([4]), ucs2('4096'))
  // one sql_variant column named v, and a row with `value` in it
  const variantRow = value => Buffer.concat([
    Buffer.from([0x81, 1, 0, 0, 0, 0, 0, 0, 0, 0x62, 0x49, 0x1F, 0, 0, 1]), ucs2('v'),
    Buffer.from([0xD1, ...value])
  ])

  let server, sockets, received, pool

  // starts a server that answers a login with `login`, the query 'select @@test' with `response`
  // and anything else with an empty result, and makes a pool that connects to it. The query
  // 'select @@wait' gets no answer until it is cancelled, which is answered with `cancelled`. When
  // `finished` is false, the server never sends the end of `response`. `split` sends that many bytes
  // of `response` before the rest of it
  const createPool = async ({ encryption = ENCRYPT_NOT_SUP, login = [], response = [], finished = true, split = 0, cancelled = [], encrypt = false } = {}) => {
    server = net.createServer(socket => {
      sockets.push(socket)
      socket.on('error', () => {})
      let buffer = Buffer.alloc(0)
      socket.on('data', data => {
        buffer = Buffer.concat([buffer, data])
        while (buffer.length >= 8 && buffer.length >= buffer.readUInt16BE(2)) {
          const message = buffer.subarray(0, buffer.readUInt16BE(2))
          buffer = buffer.subarray(message.length)
          received.push(message[0])
          if (message[0] === PRELOGIN) {
            socket.write(packet(Buffer.from([1, 0, 6, 0, 1, 0xFF, encryption])))
          } else if (message[0] === LOGIN7) {
            socket.write(packet(Buffer.concat([...login, loginAck, done])))
          } else if (message[0] === ATTENTION) {
            socket.write(Buffer.concat(cancelled.map(data => packet(data))))
          } else if (message.includes(ucs2('select @@wait'))) {
            server.emit('waiting')
          } else if (message.includes(ucs2('select @@test'))) {
            const data = Buffer.concat(response)
            const rest = finished ? packet(Buffer.concat([data.subarray(split), done])) : packet(data.subarray(split), 0)
            if (split > 0) {
              socket.write(packet(data.subarray(0, split), 0))
              // packets that arrive together are read as one
              setTimeout(() => socket.write(rest), 20)
            } else {
              socket.write(rest)
            }
          } else {
            socket.write(packet(done))
          }
        }
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    pool = new ConnectionPool({
      server: '127.0.0.1',
      port: server.address().port,
      user: 'sa',
      password: 'secret',
      options: { encrypt }
    })
    return pool
  }

  beforeEach(() => {
    sockets = []
    received = []
    server = pool = undefined
  })

  afterEach(async () => {
    await pool?.close()
    for (const socket of sockets) socket.destroy()
    if (server) await new Promise(resolve => server.close(resolve))
  })

  for (const [name, encryption] of Object.entries({ ENCRYPT_OFF, ENCRYPT_NOT_SUP })) {
    it(`should not send the login when encryption is on and the server answers ${name}`, async () => {
      await createPool({ encryption, encrypt: true })

      await assert.rejects(pool.connect(), { name: 'ConnectionError', code: 'EENCRYPT' })
      assert.ok(received.includes(PRELOGIN), 'the server should be asked for encryption')
      assert.ok(!received.includes(LOGIN7), 'the login should not be sent')
    })
  }

  it('should send the login when encryption is strict, as there is nothing to negotiate', () => {
    const guardConnection = require('../../lib/tedious/guard-connection')
    const connection = {
      config: { options: { encrypt: 'strict' } },
      messageIo: { tlsNegotiationComplete: false },
      sendLogin7Packet: () => 'sent'
    }
    guardConnection(connection)
    assert.strictEqual(connection.sendLogin7Packet(), 'sent', 'the login should be sent')
  })

  it('should connect without encryption when encryption is off', async () => {
    await createPool()

    await pool.connect()
    assert.ok(received.includes(LOGIN7), 'the login should be sent')
  })

  for (const size of ['8', '0', '-1', '511', '32768']) {
    it(`should fail to connect when the server sets a packet size of ${size}`, async () => {
      await createPool({ login: [packetSize(size)] })

      await assert.rejects(pool.connect(), { name: 'ConnectionError', message: /invalid packet size/ })
    })
  }

  for (const size of ['512', '32767']) {
    it(`should use a packet size of ${size}`, async () => {
      await createPool({ login: [packetSize(size)] })

      await pool.connect()
      const connection = await pool.acquire()
      const used = connection.messageIo.packetSize()
      pool.release(connection)
      assert.strictEqual(used, Number(size), 'the connection should use the packet size of the server')
    })
  }

  it('should fail a request when its response sets an invalid packet size, and go on with a new connection', async () => {
    await createPool({ response: [packetSize('8')] })

    await pool.connect()
    await assert.rejects(pool.request().query('select @@test'), { name: 'RequestError', message: /invalid packet size/ })
    await pool.request().query('select 1')
  })

  it('should fail a request when a sql_variant value has more properties than data, and go on with a new connection', async () => {
    // a length of 2, which is only enough for the base type of binary and the count of its 2 bytes of properties
    await createPool({ response: [variantRow([2, 0, 0, 0, 0xAD, 2, 8, 0])] })

    await pool.connect()
    await assert.rejects(pool.request().query('select @@test'), { name: 'RequestError', message: /invalid sql_variant value/i })
    await pool.request().query('select 1')
  })

  for (const [name, bytes, finished] of [
    ['is too short to have properties and never ends', [1, 0, 0, 0, 0xAD], false],
    ['is longer than a value can be and never ends', [0x51, 0x1F, 0, 0, 0xAD, 2, 8, 0], false],
    ['has the longest length there is and never ends', [0xFF, 0xFF, 0xFF, 0xFF, 0xAD, 2, 8, 0], false],
    ['has an unknown base type and never ends', [6, 0, 0, 0, 0], false],
    ['has no properties where its type needs them and never ends', [2, 0, 0, 0, 0xA7, 0], false],
    ['has properties where its type has none', [6, 0, 0, 0, 0x38, 2, 1, 2, 7, 0], true],
    // an int whose length leaves no room for its 4 bytes
    ['ends after its length does', [2, 0, 0, 0, 0x38, 0, 7, 0, 0, 0], true],
    ['ends before its length does', [7, 0, 0, 0, 0x38, 0, 7, 0, 0, 0], true]
  ]) {
    it(`should fail a request when a sql_variant value ${name}, and go on with a new connection`, async () => {
      await createPool({ response: [variantRow(bytes)], finished })

      await pool.connect()
      await assert.rejects(pool.request().query('select @@test'), { name: 'RequestError', message: /invalid sql_variant value/i })
      await pool.request().query('select 1')
    })
  }

  for (const [name, bytes, value] of [
    ['an int', [6, 0, 0, 0, 0x38, 0, 7, 0, 0, 0], 7],
    ['an empty binary', [4, 0, 0, 0, 0xAD, 2, 8, 0], Buffer.alloc(0)],
    ['a value of the longest length', [0x50, 0x1F, 0, 0, 0xAD, 2, 0x4C, 0x1F, ...Buffer.alloc(8012, 1)], Buffer.alloc(8012, 1)],
    ['a time', [6, 0, 0, 0, 0x29, 1, 0, 1, 0, 0], new Date('1970-01-01T00:00:01Z')],
    ['a datetime2', [9, 0, 0, 0, 0x2A, 1, 0, 1, 0, 0, 1, 0, 0], new Date('0001-01-02T00:00:01Z')],
    ['a datetimeoffset', [11, 0, 0, 0, 0x2B, 1, 0, 1, 0, 0, 1, 0, 0, 0, 0], new Date('0001-01-02T00:00:01Z')],
    ['a decimal', [9, 0, 0, 0, 0x6A, 2, 5, 2, 1, 7, 0, 0, 0], 0.07],
    ['a numeric', [9, 0, 0, 0, 0x6C, 2, 5, 2, 1, 7, 0, 0, 0], 0.07],
    ['a varbinary', [6, 0, 0, 0, 0xA5, 2, 8, 0, 1, 2], Buffer.from([1, 2])],
    ['a char', [11, 0, 0, 0, 0xAF, 7, 9, 4, 0xD0, 0, 0x34, 8, 0, 65, 66], 'AB'],
    ['a varchar', [11, 0, 0, 0, 0xA7, 7, 9, 4, 0xD0, 0, 0x34, 8, 0, 65, 66], 'AB'],
    ['an nchar', [11, 0, 0, 0, 0xEF, 7, 9, 4, 0xD0, 0, 0x34, 8, 0, 65, 0], 'A'],
    ['an nvarchar', [11, 0, 0, 0, 0xE7, 7, 9, 4, 0xD0, 0, 0x34, 8, 0, 65, 0], 'A'],
    ['NULL', [0, 0, 0, 0], null]
  ]) {
    it(`should read ${name} from a sql_variant column`, async () => {
      await createPool({ response: [variantRow(bytes)] })

      await pool.connect()
      const { recordset } = await pool.request().query('select @@test')
      assert.deepStrictEqual([...recordset], [{ v: value }], 'the value should be read as it was sent')
    })
  }

  for (const arrived of [1, 2, 3, 4, 5]) {
    it(`should read a sql_variant value when only ${arrived} of its first 6 bytes have arrived`, async () => {
      const value = [6, 0, 0, 0, 0x38, 0, 7, 0, 0, 0]
      const response = variantRow(value)
      await createPool({ response: [response], split: response.length - value.length + arrived })

      await pool.connect()
      const { recordset } = await pool.request().query('select @@test')
      assert.deepStrictEqual([...recordset], [{ v: 7 }], 'the value should be read as it was sent')
    })
  }

  itWithTedious19('should not change how a connection that an app makes with tedious itself reads a sql_variant value', async () => {
    // an int whose length leaves no room for its 4 bytes, which tedious 19 reads as if it did
    await createPool({ response: [variantRow([2, 0, 0, 0, 0x38, 0, 7, 0, 0, 0])] })
    const connection = new tds.Connection({
      server: '127.0.0.1',
      authentication: { type: 'default', options: { userName: 'sa', password: 'secret' } },
      options: { port: server.address().port, encrypt: false }
    })

    try {
      await new Promise((resolve, reject) => connection.connect(err => err ? reject(err) : resolve()))
      const values = []
      await new Promise((resolve, reject) => {
        const request = new tds.Request('select @@test', err => err ? reject(err) : resolve())
        request.on('row', columns => values.push(columns[0].value))
        connection.execSqlBatch(request)
      })
      assert.deepStrictEqual(values, [7], 'the value should be read as tedious reads it')
    } finally {
      connection.close()
    }
  })

  it('should fail a paused request when the rest of its response has a wrong token, and go on with a new connection', async () => {
    await createPool({ response: [info, loginAck] })

    await pool.connect()
    const request = pool.request()
    request.stream = true
    request.on('info', () => {
      request.pause()
      setImmediate(() => request.resume())
    })
    const failed = new Promise(resolve => request.once('error', resolve))
    request.query('select @@test')
    const err = await failed
    assert.strictEqual(err.name, 'RequestError', 'the request should fail with a RequestError')
    assert.match(err.message, /Unexpected token `LOGINACK`/)
    await pool.request().query('select 1')
  })

  // gives the error of a streaming request that calls `onInfo` for each message from the server
  const streamError = onInfo => new Promise((resolve, reject) => {
    const request = pool.request()
    request.stream = true
    request.on('info', () => onInfo(request))
    request.once('error', resolve)
    request.once('done', () => reject(new Error('the request should not complete')))
    request.query('select @@test')
  })
  const pauseAndResume = request => {
    request.pause()
    setImmediate(() => request.resume())
  }

  for (const [name, rest, finished, message] of [
    ['has a wrong token and never ends', loginAck, false, /Unexpected token `LOGINACK`/],
    ['sets an invalid packet size', packetSize('8'), true, /invalid packet size/],
    ['sets an invalid packet size and never ends', packetSize('8'), false, /invalid packet size/]
  ]) {
    it(`should fail a paused request when the rest of its response ${name}, and go on with a new connection`, async () => {
      await createPool({ response: [info, rest], finished })

      await pool.connect()
      const err = await streamError(pauseAndResume)
      assert.strictEqual(err.name, 'RequestError', 'the request should fail with a RequestError')
      assert.match(err.message, message)
      await pool.request().query('select 1')
    })
  }

  // only the checks for tedious 19 make an error of these. tedious 20 uses them as they are
  const noPrototype = Object.assign(Object.create(null), { secret: 'hidden' })
  const notInspectable = Object.assign(() => {}, { [inspect.custom] () { throw new Error('should not be inspected') } })
  const { proxy: revoked, revoke } = Proxy.revocable({}, {})
  revoke()
  for (const [value, message, name = inspect(value)] of [
    [undefined, 'A listener threw undefined instead of an error'],
    [null, 'A listener threw null instead of an error'],
    ['', "A listener threw '' instead of an error"],
    [Symbol('test'), 'A listener threw Symbol(test) instead of an error'],
    [42, 'A listener threw 42 instead of an error'],
    [noPrototype, 'A listener threw a value of type object instead of an error', 'an object without a prototype'],
    [notInspectable, 'A listener threw a value of type function instead of an error', 'a function'],
    [revoked, 'A listener threw a value of type object instead of an error', 'a revoked proxy'],
    ['text', 'text']
  ]) {
    for (const paused of [false, true]) {
      itWithTedious19(`should fail a request when a listener throws ${name}${paused ? ' after a pause' : ''}, and go on with a new connection`, async () => {
        await createPool({ response: [info, info] })

        await pool.connect()
        let count = 0
        const err = await streamError(request => {
          if (paused && ++count === 1) return pauseAndResume(request)
          throw value
        })
        assert.strictEqual(err.name, 'RequestError', 'the request should fail with a RequestError')
        assert.strictEqual(err.message, message)
        assert.ok('cause' in err.originalError, 'the error should have a cause')
        assert.strictEqual(err.originalError.cause, value, 'the cause should be the value that was thrown')
        await pool.request().query('select 1')
      })
    }
  }

  it('should keep the message when a listener throws an error of another realm', async () => {
    await createPool({ response: [info, info] })

    await pool.connect()
    const thrown = vm.runInNewContext("new TypeError('boom')")
    const err = await streamError(() => { throw thrown })
    assert.strictEqual(err.name, 'RequestError', 'the request should fail with a RequestError')
    assert.strictEqual(err.message, 'TypeError: boom')
  })

  it('should keep an error that is not made by the Error constructor', async () => {
    await createPool({ response: [info, info] })

    await pool.connect()
    const thrown = Object.assign(Object.create(Error.prototype), { message: 'boom' })
    const err = await streamError(() => { throw thrown })
    assert.strictEqual(err.name, 'RequestError', 'the request should fail with a RequestError')
    assert.strictEqual(err.message, 'boom')
  })

  const attentionAck = Buffer.concat([Buffer.from([0xFD, 0x20]), Buffer.alloc(11)])
  const malformed = Buffer.concat([variantRow([1, 0, 0, 0, 0xAD, 8, 0, 0]), done])
  for (const [name, cancelled, error, test = it] of [
    ['is answered as it should be', [done, attentionAck], { code: 'ECANCEL' }],
    ['gets a malformed answer to the cancel', [done, Buffer.concat([packetSize('8'), attentionAck])], { message: /invalid packet size/ }],
    // tedious 20 does not handle a malformed response to a cancelled request yet
    ['gets a malformed response and an answer to the cancel', [malformed, attentionAck], { message: /invalid sql_variant value/i }, itWithTedious19],
    ['gets an invalid packet size and an answer to the cancel', [Buffer.concat([packetSize('8'), done]), attentionAck], { message: /invalid packet size/ }, itWithTedious19],
    ['gets a malformed response and a malformed answer to the cancel', [malformed, Buffer.concat([packetSize('8'), attentionAck])], { message: /invalid sql_variant value/i }, itWithTedious19]
  ]) {
    test(`should fail a cancelled request that ${name}, and go on`, async () => {
      await createPool({ cancelled })

      await pool.connect()
      const request = pool.request()
      const waiting = new Promise(resolve => server.once('waiting', resolve))
      const query = request.query('select @@wait')
      await waiting
      request.cancel()
      await assert.rejects(query, { name: 'RequestError', ...error })
      await pool.request().query('select 1')
    })
  }
})

describe('useTimeZone() test helper', () => {
  const offsets = () => [Date.UTC(2026, 0, 1), Date.UTC(2026, 6, 1)].map(time => new Date(time).getTimezoneOffset())

  it('should put back the time zone and TZ that were in use', () => {
    const savedTZ = process.env.TZ
    const savedOffsets = offsets()

    // Kolkata has no daylight saving time and is not UTC, so its offsets differ from the
    // ones of most zones; New York is the other choice for a process that is in Kolkata
    const restore = useTimeZone(savedOffsets[0] === -330 ? 'America/New_York' : 'Asia/Kolkata')
    restore()

    assert.deepStrictEqual(offsets(), savedOffsets, 'the offsets should be the ones in use before')
    assert.strictEqual(process.env.TZ, savedTZ, 'TZ should have its value from before')
  })
})
