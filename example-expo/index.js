import { registerRootComponent } from 'expo';

// A build made with EXPO_PUBLIC_BENCH=1 opens the benchmark screen instead of
// the demo (see stress/bench/README.md). Expo inlines the variable at bundle
// time, so the demo build does not ship Bench.js.
const Root =
  process.env.EXPO_PUBLIC_BENCH === '1'
    ? require('./Bench').default
    : require('./App').default;

registerRootComponent(Root);
