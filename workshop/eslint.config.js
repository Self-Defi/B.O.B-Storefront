import ts from '@typescript-eslint/parser'

export default [
  {
    files: ['src/**/*.ts', 'test/**/*.js', 'public/**/*.js'],
    languageOptions: { parser: ts, ecmaVersion: 'latest' },
    rules: {
      'no-debugger': 'error',
      'no-unreachable': 'error',
      'no-duplicate-case': 'error',
      'no-empty': 'error'
    }
  }
]
