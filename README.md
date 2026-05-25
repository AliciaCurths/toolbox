# toolbox

Personal collection of small utility scripts and tools.

| Tool | Description |
|------|-------------|
| [pdftomd](pdftomd/) | Convert a PDF to Markdown using `pymupdf4llm` |

---

## pdftomd

Converts a PDF file to Markdown via [`pymupdf4llm`](https://pymupdf.readthedocs.io/en/latest/pymupdf4llm/).

**Platform:** Windows

**Usage**

```
pdftomd path/to/input.pdf path/to/output.md
```

The command can be run from any directory.

**Setup**

1. Create and activate a virtual environment inside `pdftomd/`, then install the dependency:
   ```
   cd pdftomd
   python -m venv .venv
   .venv\Scripts\activate
   pip install pymupdf4llm
   ```

2. Add the `pdftomd\` folder to your Windows `PATH` environment variable (via *System Properties → Environment Variables*). This makes the `pdftomd` command available globally.

The `.cmd` file delegates to `pdftomd.sh` via Git Bash, which runs the conversion using the bundled `.venv`.
