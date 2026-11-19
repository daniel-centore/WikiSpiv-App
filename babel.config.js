module.exports = function(api) {
  api.cache(true);
  return {
    // babel-preset-expo already adds the react-native-worklets plugin automatically
    // (react-native-reanimated/plugin is just an alias for it in Reanimated 4), so
    // listing it here would apply the worklets transform twice.
    presets: ['babel-preset-expo'],
  };
};
