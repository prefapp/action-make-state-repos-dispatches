const js = require('@eslint/js')
const github = require('eslint-plugin-github').default
const jest = require('eslint-plugin-jest')
const globals = require('globals')
const babelParser = require('@babel/eslint-parser')

module.exports = [
  {
    ignores: ['**/lib/**', '**/node_modules/**', '**/dist/**', '**/coverage/**']
  },
  js.configs.recommended,
  github.getFlatConfigs().recommended,
  jest.configs['flat/recommended'],
  {
    files: ['**/*.js'],
    languageOptions: {
      parser: babelParser,
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.commonjs,
        ...globals.es2021,
        ...globals.jest,
        ...globals.node
      },
      parserOptions: {
        requireConfigFile: false,
        babelOptions: {
          babelrc: false,
          configFile: false,
          presets: ['jest']
        }
      }
    },
    rules: {
      camelcase: 'off',
      'eslint-comments/no-use': 'off',
      'eslint-comments/no-unused-disable': 'off',
      'i18n-text/no-en': 'off',
      'import/no-commonjs': 'off',
      'import/no-namespace': 'off',
      'no-console': 'off',
      'no-unused-vars': 'off',
      'prettier/prettier': 'error',
      semi: 'off'
    }
  }
]
