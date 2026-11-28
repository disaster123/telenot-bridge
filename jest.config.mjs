export default {
    testEnvironment: 'node',
    transform: {},
    moduleFileExtensions: ['js', 'mjs'],
    testMatch: ['**/__tests__/**/*.mjs', '**/?(*.)+(spec|test).mjs'],
    verbose: true,
    moduleNameMapper: {
        '/config/config[.]mjs$': '<rootDir>/src/config-example/config.mjs',
        '^@/(.*)$': '<rootDir>/src/$1',
    },
    fakeTimers: {
        enableGlobally: true,
        legacyFakeTimers: false,
    },
}
