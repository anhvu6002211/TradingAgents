import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionAt } from './forex-strategy.mjs';

const utc = (year, month, day, hour, minute = 0, second = 0, ms = 0) =>
  Date.UTC(year, month - 1, day, hour, minute, second, ms);

const seasons = [
  { name: 'winter', year: 2026, month: 1, day: 15 },
  { name: 'summer', year: 2026, month: 7, day: 15 },
];

const boundaries = [
  { hour: 7, at: 'EUROPE', before: 'ASIA' },
  { hour:13, at: 'EUROPE_US', before: 'EUROPE' },
  { hour: 16, at: 'US', before: 'EUROPE_US' },
  { hour: 21, at: 'OFF_HOURS', before: 'US' },
];

for (const season of seasons) {
  test(`sessionAt: ${season.name} UTC boundaries`, () => {
    for (const { hour, at, before } of boundaries) {
      const boundary = utc(season.year, season.month, season.day, hour);
      assert.equal(
        sessionAt(boundary - 1),
        before,
        `${hour}:00 UTC minus 1ms should be ${before}`,
      );
      assert.equal(sessionAt(boundary), at, `${hour}:00 UTC should be ${at}`);
    }
  });

  test(`sessionAt: ${season.name} midnight and end of day`, () => {
    const dayStart = utc(season.year, season.month, season.day, 0);
    const dayEnd = utc(season.year, season.month, season.day, 23, 59, 59, 999);

    assert.equal(sessionAt(dayStart - 1), 'OFF_HOURS');
    assert.equal(sessionAt(dayStart), 'ASIA');
    assert.equal(sessionAt(dayEnd), 'OFF_HOURS');
  });

  test(`sessionAt: ${season.name} interior timestamps`, () => {
    const cases = [
      [0, 0, 0, 0, 'ASIA'],
      [6, 59, 59, 999, 'ASIA'],
      [7, 0, 0, 0, 'EUROPE'],
      [12, 59, 59, 999, 'EUROPE'],
      [13, 0, 0, 0, 'EUROPE_US'],
      [15, 59, 59, 999, 'EUROPE_US'],
      [16, 0, 0, 0, 'US'],
      [20, 59, 59, 999, 'US'],
      [21, 0, 0, 0, 'OFF_HOURS'],
      [23, 59, 59, 999, 'OFF_HOURS'],
    ];

    for (const [hour, minute, second, ms, expected] of cases) {
      const epoch = utc(season.year, season.month, season.day, hour, minute, second, ms);
      assert.equal(
        sessionAt(epoch),
        expected,
        `${hour}:${minute}:${second}.${ms} UTC should be ${expected}`,
      );
    }
  });
}

test('sessionAt: summer and winter use the same UTC buckets', () => {
  for (const hour of [0, 6, 7, 12, 13, 15, 16, 20, 21, 23]) {
    const winter = utc(2026, 1, 15, hour);
    const summer = utc(2026, 7, 15, hour);
    assert.equal(sessionAt(summer), sessionAt(winter), `UTC hour ${hour} should match`);
  }
});
