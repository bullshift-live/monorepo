"""Extract the main DOCX body or PDF text in a resource-limited subprocess."""
import io
import os
import resource
import sys
import zipfile
from xml.parsers import expat

MIB = 1024 * 1024
resource.setrlimit(resource.RLIMIT_AS, (384 * MIB, 384 * MIB))
resource.setrlimit(resource.RLIMIT_CPU, (8, 9))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

if sys.argv[1] == ".pdf":
    # Page breaks delimit locations for citations. Poppler reads and writes pipes.
    os.execlp("pdftotext", "pdftotext", "-enc", "UTF-8", "-", "-")

word_namespaces = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
}
inside_text = False
output_size = 0


def emit(text):
    global output_size
    data = text.encode("utf-8")
    output_size += len(data)
    if output_size > 20 * MIB:
        raise ValueError("extracted text too large")
    sys.stdout.buffer.write(data)


def start(tag, attrs):
    global inside_text
    namespace, _, name = tag.partition(" ")
    if namespace not in word_namespaces:
        return
    if name == "t":
        inside_text = True
    elif name in ("br", "tab"):
        emit(" ")


def end(tag):
    global inside_text
    namespace, _, name = tag.partition(" ")
    if namespace not in word_namespaces:
        return
    if name == "t":
        inside_text = False
    elif name == "p":
        emit("\n")


def reject_doctype(*args):
    raise ValueError("DTD declarations are unsupported")


with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read(20 * MIB + 1))) as archive:
    body = archive.getinfo("word/document.xml")
    if body.file_size > 48 * MIB:
        raise ValueError("document body too large")
    parser = expat.ParserCreate(namespace_separator=" ")
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = lambda text: emit(text) if inside_text else None
    parser.StartDoctypeDeclHandler = reject_doctype
    with archive.open(body) as stream:
        parser.ParseFile(stream)
