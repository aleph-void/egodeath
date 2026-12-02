// Bundles egodeath (from dist/, so run `npm run build` first) into a Web Worker
// for the site's playground. Output: site/assets/playground/egodeath.worker.js,
// or the directory in EGODEATH_SITE_OUT. Run with `npm run build:site`.
'use strict';
const path = require('path');
const webpack = require('webpack');
const snapshotGlobals = require('./snapshot-globals');

module.exports = {
  mode: 'production',
  target: 'webworker',
  entry: path.join(__dirname, 'worker.js'),
  output: {
    path: path.resolve(process.env.EGODEATH_SITE_OUT || path.join(__dirname, '../../site/assets/playground')),
    filename: 'egodeath.worker.js',
  },
  resolve: {
    alias: {
      jsdom: path.join(__dirname, 'jsdom-stub.js'),
      crypto: path.join(__dirname, 'crypto-shim.js'),
    },
    // recast imports fs/path/os only for its file-based helpers, which egodeath never calls.
    fallback: { fs: false, path: false, os: false, assert: false, util: false },
  },
  plugins: [
    new webpack.DefinePlugin({
      __EGODEATH_GLOBALS__: JSON.stringify(snapshotGlobals()),
      'process.env.EGODEATH_DEBUG_REGEXP': 'undefined',
    }),
  ],
  performance: { hints: false },
};
