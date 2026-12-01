module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      CREATE TABLE ors_directions_quota (
        key_hash text PRIMARY KEY,
        state jsonb NOT NULL DEFAULT '{}'::jsonb
      );
    `);
  },

  async down(queryInterface) {
    await queryInterface.dropTable('ors_directions_quota');
  }
};
