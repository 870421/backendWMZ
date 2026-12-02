const profile = (shareFactor, weightFactor, minSeconds = 0) => ({
  shareFactor,
  weightFactor,
  minSeconds
});

const INITIAL_SHARE = 0.8;
const EXTRA_PROFILES = [
  profile(0.6, 1.4),
  profile(0.7, 1.6, 120),
  profile(0.5, 1.8, 300),
  profile(0.4, 2, 600)
];

module.exports = { INITIAL_SHARE, EXTRA_PROFILES };
