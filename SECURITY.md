# Security

Unworn runs in a browser tab; its automation tools, as they are built, launch a local browser from
the command line. It handles no accounts and stores no user data. Problems worth reporting
privately include: a way for a page under test to escape the browser Unworn launched, a way for
input to a command-line tool to run unintended commands, or a compromised dependency.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting instead: on the repository page,
open **Security → Report a vulnerability**. You will get a reply as soon as the report is read, and
credit in the fix unless you prefer otherwise.

## Supported versions

The project has not made a release yet; fixes go to the `main` branch.
