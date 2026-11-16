module.exports = {
  moduleDirectories: ['node_modules'],
  snapshotSerializers: ['jest-serializer-html'],
  transform: {
    '\\.(t|j)sx?$': 'ts-jest',
  },
  globals: {
    'ts-jest': {
      tsconfig: '<rootDir>/jest.tsconfig.json',
    },
  },
  moduleNameMapper: {
    '\\.(jpg|jpeg|png|gif|eot|otf|webp|svg|ttf|woff|woff2|mp4|webm|wav|mp3|m4a|aac|oga)$': '<rootDir>/t/fileMock.js',
    '\\.(s?css|less)$': '<rootDir>/t/styleMock.js',
    '^electron$': '<rootDir>/t/electron.js',
    // jest 26 does not read this package's exports map and picks its esm source
    '^@marijn/find-cluster-break$': '<rootDir>/node_modules/@marijn/find-cluster-break/dist/index.cjs',
    // mermaid 11 has no main field and jest 26 does not read its exports map; the preview tests draw no diagrams
    '^mermaid$': '<rootDir>/t/mermaidMock.js',
    // marked 16 names its esm build as main and has no commonjs one; its umd build is what jest 26 can load
    '^marked$': '<rootDir>/node_modules/marked/lib/marked.umd.js',
  },
  // every dependency ships commonjs, so none of them goes through the transform;
  // running them through it made the compiler read library code it cannot parse
  transformIgnorePatterns: ['/node_modules/'],

  setupFilesAfterEnv: ['<rootDir>/t/setupTests.js'],

  // packaged builds land here, and jest reads a .snap package as a snapshot file
  modulePathIgnorePatterns: ['<rootDir>/release/', '<rootDir>/release-stores/', '<rootDir>/build/'],

  modulePaths: ['<rootDir>'],
}
