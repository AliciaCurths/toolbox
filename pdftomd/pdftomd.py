import pymupdf4llm

# Convert PDF to markdown
md_text = pymupdf4llm.to_markdown("input.pdf")

# Write to file
with open("output.md", "w", encoding="utf-8") as f:
    f.write(md_text)

print(f"Converted {len(md_text)} characters to output.md")