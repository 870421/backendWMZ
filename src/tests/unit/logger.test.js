const { logger, redact } = require('../../utils/logger');

// The secrets of the environment never reach a log line, even inside an error message. This used to
// be checked with the key of the route assistant, which was removed (ADR-041).
describe('logger', () => {
  const FAKE_KEY = 'ors-fake-key-1234567890';
  const saved = {};
  let output;

  beforeEach(() => {
    ['ORS_API_KEY', 'LOG_LEVEL'].forEach((name) => {
      saved[name] = process.env[name];
    });
    process.env.ORS_API_KEY = FAKE_KEY;
    process.env.LOG_LEVEL = 'debug';
    output = '';
    jest.spyOn(process.stdout, 'write').mockImplementation((line) => {
      output += line;
      return true;
    });
    jest.spyOn(process.stderr, 'write').mockImplementation((line) => {
      output += line;
      return true;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.entries(saved).forEach(([name, value]) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  });

  it('hides a secret of the environment and a Bearer token even if some code logs them', () => {
    logger.error(`failed with key ${FAKE_KEY} and header Authorization: Bearer abc.def-123`);

    expect(output).not.toContain(FAKE_KEY);
    expect(output).not.toContain('abc.def-123');
    expect(output).toContain('[REDACTED]');
    expect(output).toMatch(/ ERROR failed with key/);
  });

  it('does not hide short values, which would hide ordinary words', () => {
    process.env.ORS_API_KEY = 'ruta';

    expect(redact('una ruta corta')).toBe('una ruta corta');
  });

  it('writes nothing below the level', () => {
    process.env.LOG_LEVEL = 'warn';
    logger.info('nothing to see');
    logger.warn('something to see');

    expect(output).not.toContain('nothing to see');
    expect(output).toContain('WARN something to see');
  });
});
