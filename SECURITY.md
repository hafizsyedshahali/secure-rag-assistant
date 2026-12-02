# Security policy

## Reporting a vulnerability

Please report security issues privately, not in a public issue:

- through GitHub's **Report a vulnerability** button on this repository's Security tab, or
- by email to hafizsyedshahali@gmail.com.

Include what you found, how to reproduce it, and what an attacker could do with it. You will get a reply within a few days.

## Scope

This repository's code: the chat route, guards, retrieval, rate limits, provider layer, index build and eval runner. For the live site that uses it, see https://www.shahali.dev/.well-known/security.txt.

The example configuration in `config/*.example.ts` is deliberately small. Ways around its example patterns are expected and are not vulnerabilities; issues in the code that applies them are.
