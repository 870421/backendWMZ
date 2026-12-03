const { getShadowArea } = require('../../services/shadow/shadowAreaService');

async function getArea(req, res, next) {
  try {
    res.status(200).json(await getShadowArea(req.query));
  } catch (error) {
    next(error);
  }
}

module.exports = { getArea };
