const { Router } = require('express');

const { getArea } = require('../controllers/shadowController');

const shadowRouter = Router();

shadowRouter.get('/area', getArea);

module.exports = { shadowRouter };
