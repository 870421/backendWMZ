const { QueryTypes } = require('sequelize');
const { withStatementTimeout } = require('./statementTimeout');
const { sequelize } = require('../config/database');

function updateQuota(keyHash, change) {
  return withStatementTimeout(1500, async (transaction) => {
    const options = { bind: [keyHash], transaction };
    await sequelize.query(
      'INSERT INTO ors_directions_quota (key_hash) VALUES ($1) ON CONFLICT DO NOTHING',
      options
    );
    const [{ state }] = await sequelize.query(
      'SELECT state FROM ors_directions_quota WHERE key_hash = $1 FOR UPDATE',
      { ...options, type: QueryTypes.SELECT }
    );
    const [{ now }] = await sequelize.query(
      'SELECT EXTRACT(epoch FROM clock_timestamp())::float8 * 1000 AS now',
      { transaction, type: QueryTypes.SELECT }
    );
    const result = change(state, now);
    await sequelize.query('UPDATE ors_directions_quota SET state = $2::jsonb WHERE key_hash = $1', {
      bind: [keyHash, JSON.stringify(state)],
      transaction
    });
    return result;
  });
}

module.exports = { updateQuota };
