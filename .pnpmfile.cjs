// typescript-eslint does not support TypeScript 7 yet
// (https://github.com/typescript-eslint/typescript-eslint/issues/10940).
// Give the ESLint packages the TypeScript 6 API from the side-by-side package.
// Remove once typescript-eslint supports TypeScript 7.
const TS6 = 'npm:@typescript/typescript6@6.0.2'

module.exports = {
  hooks: {
    readPackage(pkg) {
      if (
        pkg.name === 'typescript-eslint' ||
        pkg.name === 'ts-api-utils' ||
        pkg.name?.startsWith('@typescript-eslint/')
      ) {
        if (pkg.peerDependencies?.typescript) {
          delete pkg.peerDependencies.typescript
          pkg.dependencies = { ...pkg.dependencies, typescript: TS6 }
        }
      }
      return pkg
    },
  },
}
