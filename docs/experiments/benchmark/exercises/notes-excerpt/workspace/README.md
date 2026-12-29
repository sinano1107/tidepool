# notes

A small command line tool over a directory of Markdown notes.

```
node src/cli.js list <dir>          one line per note: date, title, tags, excerpt
node src/cli.js show <dir> <id>     one note in full
node src/cli.js tags <dir>          every tag with its number of notes
```

- `src/` holds the commands, the store and the output formats.
- `legacy/` holds the text helpers of the first version, which the commands still use.

Run the tests with `node --test`.
