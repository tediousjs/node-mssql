'use strict'

// Moves the process to another time zone, and returns a function that moves it back.
//
// On Windows, Node.js changes the time zone when TZ gets a value, but not when TZ is deleted.
// So the zone that was in use is given to TZ again before TZ is deleted, which puts the zone
// back on every platform.
module.exports = function useTimeZone (timeZone) {
  const savedTZ = process.env.TZ
  const savedZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  process.env.TZ = timeZone

  return () => {
    if (savedTZ === undefined) {
      process.env.TZ = savedZone
      delete process.env.TZ
    } else {
      process.env.TZ = savedTZ
    }
  }
}
