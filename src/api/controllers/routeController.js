const { calculateFastestRoute } = require('../../services/routing/fastestRouteService');
const { calculatePreferredRoute } = require('../../services/routing/preferredRouteService');
const { calculateRecommendedRoute } = require('../../services/routing/recommendedRouteService');
const { calculateShadedRouteComparison } = require('../../services/routing/shadedRouteService');

async function postFastestRoute(req, res, next) {
  try {
    const route = await calculateFastestRoute(req.body);
    res.status(200).json({ route });
  } catch (error) {
    next(error);
  }
}

async function postShadedRoute(req, res, next) {
  try {
    const comparison = await calculateShadedRouteComparison(req.body);
    res.status(200).json({ comparison });
  } catch (error) {
    next(error);
  }
}

// Route of the user's answers (PBI-18): they become the weights of PBI-6 (ADR-036).
async function postPreferredRoute(req, res, next) {
  try {
    const comparison = await calculatePreferredRoute(req.body);
    res.status(200).json({ comparison });
  } catch (error) {
    next(error);
  }
}

// Recommended route (PBI-9.1): the weights are chosen with the current weather (ADR-029).
async function postRecommendedRoute(req, res, next) {
  try {
    const comparison = await calculateRecommendedRoute(req.body);
    res.status(200).json({ comparison });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  postFastestRoute,
  postRecommendedRoute,
  postPreferredRoute,
  postShadedRoute
};
