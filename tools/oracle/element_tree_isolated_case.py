# SPDX-License-Identifier: AGPL-3.0-only
"""One isolated case for gen_element_tree_isolated.py, which starts it inside the sandbox.

Every call is made at the module level (caller depth 1), except for "recursion". Reads the
case as JSON from stdin and prints [step, result]. A result is a value or an error.
"""
import copy
import functools
import io
import json
import os
import sys
import xml.etree.ElementTree as ET

SVG = "http://www.w3.org/2000/svg"
PATH = os.path.join(os.environ["TMPDIR"], f"isolated-{os.getpid()}.xml")
request = json.load(sys.stdin)
kind = request["kind"]
step = "done"
value = None
failure = None


def data(parts):
    return b"".join(text.encode("latin-1") * count for text, count in parts)


def read(path):
    with open(path, "rb") as file:
        return file.read().decode("latin-1")


def tree_rows(root):
    rows = []
    stack = [(root, 0)]
    while stack:
        element, depth = stack.pop()
        rows.append([depth, element.tag, [list(item) for item in element.attrib.items()], element.text, element.tail])
        stack.extend((child, depth + 1) for child in reversed(list(element)))
    return rows


def call_at(frames, action):
    """Calls action (a C callable around a Python function) from a stack of this many frames."""
    def descend(remaining):
        if remaining > 0:
            return descend(remaining - 1)
        action()

    frame, current = sys._getframe(), 0
    while frame is not None:
        frame, current = frame.f_back, current + 1
    descend(frames - current - 1)


def failed_attempt():
    ET.tostring(ET.parse(io.BytesIO(b"<a>" * 5000 + b"</a>" * 5000)).getroot(), encoding="utf-8")


document_elements_by_id = {}
clip_path_defs = {}


def _tag_local_name(element):
    return element.tag.rsplit("}", 1)[-1]


def _index_document_element(candidate):  # as in VectorProcessor._parse_svg
    candidate_tag = _tag_local_name(candidate)
    clip_id = str(candidate.get("id", "") or "").strip()
    if clip_id:
        document_elements_by_id.setdefault(clip_id, candidate)
    if clip_id and candidate_tag == "clipPath":
        clip_path_defs[clip_id] = candidate
    for child in list(candidate):
        _index_document_element(child)


if kind == "recover":
    try:
        failed_attempt()
    except RecursionError:
        pass
    else:
        raise SystemExit("the first attempt must fail")

root = ET.parse(io.BytesIO(data(request["input"]))).getroot()
try:
    if kind == "output":
        item = request["item"]
        if item == 0:
            value = ET.tostring(root, encoding="utf-8").decode("latin-1")
        elif item == 1:
            ET.ElementTree(root).write(PATH, encoding="utf-8", xml_declaration=True)
            value = read(PATH)
        elif item == 2:
            result = copy.deepcopy(root)
            value = tree_rows(result)
        else:
            child = root[(item - 3) // 2]
            if item % 2 == 1:
                value = ET.tostring(child, encoding="utf-8").decode("latin-1")
            else:
                result = copy.deepcopy(child)
                ET.ElementTree(result).write(PATH, encoding="utf-8", xml_declaration=True)
                value = read(PATH)
    elif kind == "recursion":
        if request["function"] == "tostring":
            action = functools.partial(ET.tostring, root, encoding="utf-8")
        elif request["function"] == "write":
            action = functools.partial(ET.ElementTree(root).write, PATH, encoding="utf-8", xml_declaration=True)
        else:
            held = list(root.iter())
            action = functools.partial(copy.deepcopy, root)
        if request["caller"] > 1:
            call_at(request["caller"], action)
        elif request["function"] == "tostring":
            ET.tostring(root, encoding="utf-8")
        elif request["function"] == "write":
            ET.ElementTree(root).write(PATH, encoding="utf-8", xml_declaration=True)
        else:
            copy.deepcopy(root)
    elif kind == "filter":
        value = ET.tostring(root, encoding="utf-8").decode("latin-1")
    elif kind == "surface":
        ET.ElementTree(root).write(PATH, encoding="utf-8", xml_declaration=True)
        value = read(PATH)
    else:  # clip, recover
        step = "index"
        _index_document_element(root)
        definition = clip_path_defs["clip"]
        fragment = ET.Element(f"{{{SVG}}}svg")
        step = "deepcopy"
        for child in list(definition):
            fragment.append(copy.deepcopy(child))
        step = "tostring"
        value = ET.tostring(fragment, encoding="utf-8").decode("latin-1")
        step = "done"
except RecursionError as error:
    failure = [type(error).__name__, str(error)]
print(json.dumps([step, value if failure is None else {"error": failure}]))
