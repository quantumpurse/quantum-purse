const webpack = require("webpack");

module.exports = function (config) {
  config.set({
    // dao-devnet runs a throwaway CKB dev chain for the nervos_dao and transfer tests.
    frameworks: ["mocha", "dao-devnet"],
    files: [
      // Prints each test's name as it starts. It holds no tests of its own.
      "tests/log_running_test.ts",
      "tests/*.test.ts",
      {
        pattern: "node_modules/quantum-purse-key-vault/quantum_purse_key_vault_bg.wasm",
        type: "wasm",
        served: true,
        included: false,
      },
      // The quantum-resistant lock program those tests deploy to the dev chain.
      {
        pattern: "tests/fixtures/*.bin",
        served: true,
        included: false,
        watched: false,
      },
    ],
    preprocessors: {
      "tests/**/*.ts": ["webpack"],
    },
    webpack: {
      mode: "development",
      module: {
        rules: [
          {
            test: /\.(ts|js)$/,
            use: [
              {
                loader: "babel-loader",
                options: {
                  presets: ["@babel/preset-env"],
                },
              },
              "ts-loader",
            ],
            exclude: /node_modules/,
          },
          {
            test: /\.wasm$/,
            type: "asset/resource",
          },
          {
            test: /\.toml$/,
            use: "file-loader",
          },
        ],
      },
      resolve: {
        extensions: [".ts", ".js"],
        fallback: {
          "stream": false
        }
      },
      plugins: [
        new webpack.DefinePlugin({
          "process.env.MAIN_NET": JSON.stringify(process.env.MAIN_NET || "false"),
          "process.env.NATIVE_APP": JSON.stringify(process.env.NATIVE_APP || "false"),
        }),
      ],
    },
    mime: {
      "application/wasm": ["wasm"],
    },
    browsers: ['ChromeWithFlags'],
    customLaunchers: {
      ChromeWithFlags: {
        // Headless, so a test run does not open a browser window.
        base: 'ChromeHeadless',
        flags: ['--enable-features=SharedArrayBuffer'],
      },
    },
    singleRun: true,
    plugins: [
      "karma-mocha",
      "karma-chai",
      "karma-chrome-launcher",
      "karma-webpack",
      require("./tests/devnet/karma_dao_devnet"),
    ],
    logLevel: config.LOG_INFO,
  });
};
