# bridge-core

Stub package for shared bridge utilities.

This should stay intentionally thin at first. Candidate extractions:

- restart state helpers
- session-store primitives
- Discord utility helpers
- attachment capability detection

Anything that starts forcing model-specific transcript formatting into a shared abstraction probably belongs back in the individual bridge packages.
