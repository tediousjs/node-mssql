'use strict'
const { objectHasProperty, assertSafeTypeName, assertSafeTypeDeclaration, assertSafeTypeSize } = require('./utils')
const inspect = Symbol.for('nodejs.util.inspect.custom')

const TYPES = {
  VarChar (length) {
    return { type: TYPES.VarChar, length }
  },
  NVarChar (length) {
    return { type: TYPES.NVarChar, length }
  },
  Text () {
    return { type: TYPES.Text }
  },
  Int () {
    return { type: TYPES.Int }
  },
  BigInt () {
    return { type: TYPES.BigInt }
  },
  TinyInt () {
    return { type: TYPES.TinyInt }
  },
  SmallInt () {
    return { type: TYPES.SmallInt }
  },
  Bit () {
    return { type: TYPES.Bit }
  },
  Float () {
    return { type: TYPES.Float }
  },
  Numeric (precision, scale) {
    return { type: TYPES.Numeric, precision, scale }
  },
  Decimal (precision, scale) {
    return { type: TYPES.Decimal, precision, scale }
  },
  Real () {
    return { type: TYPES.Real }
  },
  Date () {
    return { type: TYPES.Date }
  },
  DateTime () {
    return { type: TYPES.DateTime }
  },
  DateTime2 (scale) {
    return { type: TYPES.DateTime2, scale }
  },
  DateTimeOffset (scale) {
    return { type: TYPES.DateTimeOffset, scale }
  },
  SmallDateTime () {
    return { type: TYPES.SmallDateTime }
  },
  Time (scale) {
    return { type: TYPES.Time, scale }
  },
  UniqueIdentifier () {
    return { type: TYPES.UniqueIdentifier }
  },
  SmallMoney () {
    return { type: TYPES.SmallMoney }
  },
  Money () {
    return { type: TYPES.Money }
  },
  Binary (length) {
    return { type: TYPES.Binary, length }
  },
  VarBinary (length) {
    return { type: TYPES.VarBinary, length }
  },
  Image () {
    return { type: TYPES.Image }
  },
  Xml () {
    return { type: TYPES.Xml }
  },
  Char (length) {
    return { type: TYPES.Char, length }
  },
  NChar (length) {
    return { type: TYPES.NChar, length }
  },
  NText () {
    return { type: TYPES.NText }
  },
  TVP (tvpType) {
    return { type: TYPES.TVP, tvpType }
  },
  UDT () {
    return { type: TYPES.UDT }
  },
  Geography () {
    return { type: TYPES.Geography }
  },
  Geometry () {
    return { type: TYPES.Geometry }
  },
  Variant () {
    return { type: TYPES.Variant }
  }
}

module.exports.TYPES = TYPES
module.exports.DECLARATIONS = {}

const SCALE_DIVISORS = [10000000, 1000000, 100000, 10000, 1000, 100, 10, 1]

const zero = function (value, length) {
  if (length == null) length = 2

  value = String(value)
  while (value.length < length) {
    value = `0${value}`
  }
  return value
}

// The SQL Server name of a type is its key in lower case, except for these. msnodesqlv8 reports
// a column's type by this name, so it is also the key in DECLARATIONS.
const SQL_NAMES = { Variant: 'sql_variant' }

for (const key in TYPES) {
  if (objectHasProperty(TYPES, key)) {
    const value = TYPES[key]
    value.declaration = objectHasProperty(SQL_NAMES, key) ? SQL_NAMES[key] : key.toLowerCase()
    module.exports.DECLARATIONS[value.declaration] = value;

    ((key, value) => {
      value[inspect] = () => `[sql.${key}]`
    })(key, value)
  }
}

module.exports.declare = (type, options) => {
  // sizes and the type name reach the generated declaration directly, so they are checked
  // here rather than trusted from whatever built the parameter. Each is read only in the
  // branch that emits it, so a type that takes no size still needs no options.
  switch (type) {
    case TYPES.VarChar: case TYPES.VarBinary: {
      const length = assertSafeTypeSize(options.length)
      return `${type.declaration} (${length > 8000 ? 'MAX' : (length == null ? 'MAX' : length)})`
    }
    case TYPES.NVarChar: {
      const length = assertSafeTypeSize(options.length)
      return `${type.declaration} (${length > 4000 ? 'MAX' : (length == null ? 'MAX' : length)})`
    }
    case TYPES.Char: case TYPES.NChar: case TYPES.Binary: {
      const length = assertSafeTypeSize(options.length)
      return `${type.declaration} (${length == null ? 1 : length})`
    }
    case TYPES.Decimal: case TYPES.Numeric: {
      const precision = assertSafeTypeSize(options.precision)
      const scale = assertSafeTypeSize(options.scale)
      return `${type.declaration} (${precision == null ? 18 : precision}, ${scale == null ? 0 : scale})`
    }
    case TYPES.Time: case TYPES.DateTime2: case TYPES.DateTimeOffset: {
      const scale = assertSafeTypeSize(options.scale)
      return `${type.declaration} (${scale == null ? 7 : scale})`
    }
    case TYPES.TVP:
      return `${assertSafeTypeName(options.tvpType)} readonly`
    default:
      // Every type in TYPES has a declaration of one word. Any other object passed as a type
      // writes its own, so it is checked, and read once.
      return assertSafeTypeDeclaration(type.declaration)
  }
}

module.exports.cast = (value, type, options) => {
  if (value == null) {
    return null
  }

  switch (typeof value) {
    case 'string':
      return `N'${value.replace(/'/g, '\'\'')}'`

    case 'number':
    case 'bigint':
      return value

    case 'boolean':
      return value ? 1 : 0

    case 'object':
      if (value instanceof Date) {
        const scale = options && options.scale != null ? Number(options.scale) : 7
        let digits = scale > 0 ? Math.min(Math.trunc(scale), 7) : 0
        let date = value
        let ns = ''

        if (digits > 0 || value.nanosecondDelta != null) {
          let ticks = value.getUTCMilliseconds() * 10000
          if (value.nanosecondDelta != null) {
            const delta = Math.round(value.nanosecondDelta * 1e7)
            if (Number.isFinite(delta)) {
              ticks += delta
            }
          }

          if (ticks >= 10000000 || ticks < 0) {
            const carry = Math.floor(ticks / 10000000)
            ticks -= carry * 10000000
            date = new Date(value.getTime() + carry * 1000)
          }

          if (digits > 0) {
            let frac = digits === 7 ? ticks : Math.trunc(ticks / SCALE_DIVISORS[digits])
            if (frac > 0) {
              while (frac % 10 === 0) {
                frac /= 10
                digits--
              }
              ns = `.${zero(frac, digits)}`
            }
          }
        }

        const year = date.getUTCFullYear()
        return `N'${year >= 0 && year < 1000 ? zero(year, 4) : year}-${zero(date.getUTCMonth() + 1)}-${zero(date.getUTCDate())} ${zero(date.getUTCHours())}:${zero(date.getUTCMinutes())}:${zero(date.getUTCSeconds())}${ns}'`
      } else if (Buffer.isBuffer(value)) {
        return `0x${value.toString('hex')}`
      }

      return null

    default:
      return null
  }
}
