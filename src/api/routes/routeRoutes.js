const { Router } = require('express');

const {
  postFastestRoute,
  postPreferredRoute,
  postRecommendedRoute,
  postShadedRoute
} = require('../controllers/routeController');

const routeRouter = Router();

routeRouter.post('/fastest', postFastestRoute);
routeRouter.post('/shaded', postShadedRoute);
routeRouter.post('/preferred', postPreferredRoute);
routeRouter.post('/recommended', postRecommendedRoute);

module.exports = { routeRouter };
