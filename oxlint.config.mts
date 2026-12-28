import config from '@iobroker/ox-config';

export default {
    ...config,
    // Files not type-checked / not part of the adapter source
    ignorePatterns: ['.dev-server/', 'build/', 'admin/words.js', 'test/', '*.config.mts'],
    rules: {
        // Code is TypeScript - types already document signatures. Don't force
        // JSDoc on every member. Oxlint has no "jsdoc/require-jsdoc", so that
        // one needs no entry any more.
        'jsdoc/require-param': 'off',
        'jsdoc/require-param-description': 'off',
        'jsdoc/require-returns-description': 'off',
    },
};
