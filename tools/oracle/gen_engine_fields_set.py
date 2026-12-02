# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results (Pydantic) for ``model_fields_set`` after validators changed fields.

    tools/oracle/run.sh python tools/oracle/gen_engine_fields_set.py

The same schemas are defined in ``web/test/engine_schema_fields_set.test.ts``.

Comparison rules (level E, written before any web result existed): values, the fields set of every model
(sorted, including nested models), ``model_dump(exclude_unset=True)`` and errors must be equal. There are no
allowed differences and no skipped cases.

What upstream does:
- ``self.field = value`` in an "after" validator (LutSourceSelection and BugReportRequest) adds the field, even
  if the value stays the same. BugReportRequest is written with ``exclude_unset=True``.
- ``object.__setattr__`` (the dynamic material fields in api/schemas/converter.py) and changes inside a list do
  not add it, on purpose for the former: generate must know which fields the client sent. So the web version
  must not record assignments automatically.
- No model uses ``validate_assignment`` or ``revalidate_instances``. This script fails if that changes.
- ``model_copy(update=…)`` is only used for requests whose fields set is not read afterwards. ``copies`` records
  what Pydantic does. The web version has no such function.
"""
from __future__ import annotations

import importlib
import json
import pkgutil
from pathlib import Path
from typing import Any

import pydantic
from pydantic import BaseModel, Field, ValidationError, model_validator

import api.app  # noqa: F401 - loads the models of every router
import api.routers
import api.schemas
from api.routers.feedback import BugReportRequest
from api.schemas.lut import LutSourceSelection
from oracle_common import FIXTURES


class Child(BaseModel):
    x: int = 0
    y: int = 0


class Parent(BaseModel):
    action: str
    label: str | None = None
    count: int = 3
    tags: list[str] = Field(default_factory=list)
    child: Child = Field(default_factory=Child)
    children: list[Child] = Field(default_factory=list)

    @model_validator(mode="after")
    def _change(self) -> "Parent":
        if self.action == "assign":
            self.label = "changed"
        elif self.action == "assign_same":
            self.count = self.count
            self.tags = self.tags
        elif self.action == "assign_two":
            self.label = None
            self.count = 9
        elif self.action == "append":
            self.tags.append("added")
        elif self.action == "object":
            object.__setattr__(self, "label", "hidden")
        elif self.action == "object_and_assign":
            object.__setattr__(self, "label", "hidden")
            self.count = 4
        elif self.action == "assign_child_field":
            self.child.x = 5
        elif self.action == "assign_list_child_field":
            for child in self.children:
                child.y = 6
        elif self.action == "replace_child":
            self.child = Child(y=7)
        elif self.action == "assign_then_fail":
            self.label = "lost"
            raise ValueError("failed after the assignment")
        return self


ACTIONS = [
    "none", "assign", "assign_same", "assign_two", "append", "object", "object_and_assign", "assign_child_field",
    "assign_list_child_field", "replace_child", "assign_then_fail",
]
PARENT_FIELDS: list[dict[str, Any]] = [
    {},
    {"label": "given", "count": 3, "tags": ["a"]},
    {"label": None, "child": {"x": 1}, "children": [{"x": 2}, {}]},
    {"child": {}, "children": [{"y": 1}]},
]
LEGACY = {"source_kind": "legacy_multi"}
REPORT = {"description": "text", "context": {
    "url": "http://localhost/", "user_agent": "test", "screen_width": 1, "screen_height": 1,
    "device_pixel_ratio": 1, "app_version": "1", "language": "en", "theme": "light", "active_tab": "converter",
    "active_session_ids": {},
}}
INPUTS: dict[str, tuple[type[BaseModel], list[Any]]] = {
    "parent": (Parent, [{"action": action, **fields} for action in ACTIONS for fields in PARENT_FIELDS]),
    "lut_source": (LutSourceSelection, [
        {**LEGACY, "lut_name": "a"}, {**LEGACY, "lut_names": ["a", "b"]},
        {**LEGACY, "lut_name": "b", "lut_names": ["a", " b "]}, {**LEGACY, "lut_name": None, "lut_names": ["a"]},
        {**LEGACY, "lut_name": "a", "lut_names": None}, LEGACY, {"lut_name": "a"},
        {"source_kind": "native_bundle", "material_type": "PLA", "vendor": "v", "db_names": ["d"]},
    ]),
    "bug_report": (BugReportRequest, [
        REPORT, {**REPORT, "user_email": "a@example.com"}, {**REPORT, "user_email": ""},
        {**REPORT, "needs_reply": True}, {**REPORT, "needs_reply": False, "user_contact": "12345"},
        {**REPORT, "user_contact": "a@example.com"}, {**REPORT, "user_contact": " 12345 "},
        {**REPORT, "user_contact": None, "user_email": "a@example.com"},
        {**REPORT, "needs_reply": True, "user_email": "a@example.com"},
        {**REPORT, "user_contact": "12345", "user_email": "a@example.com"},
    ]),
}


def fields_set(value: Any) -> Any:
    """The sorted fields set of a model and of the models in its fields."""
    if isinstance(value, BaseModel):
        nested = {name: fields_set(item) for name, item in value}
        return {
            "fields": sorted(value.model_fields_set),
            "nested": {name: item for name, item in nested.items() if item is not None},
        }
    if isinstance(value, list) and any(isinstance(item, BaseModel) for item in value):
        return [fields_set(item) for item in value]
    return None


def run(model: type[BaseModel], value: Any) -> dict[str, Any]:
    # The context of a bug report is a large model. Only its own presence matters here.
    exclude = {"context"} if model is BugReportRequest else None
    try:
        result = model.model_validate(value, from_attributes=True)
    except ValidationError as error:
        return {"input": value, "errors": [
            {"loc": list(item["loc"]), "msg": item["msg"], "type": item["type"]} for item in error.errors()]}
    sets = fields_set(result)
    if exclude:
        sets["nested"].pop("context")
    return {
        "input": value,
        "output": result.model_dump(mode="json", exclude=exclude),
        "fields_set": sets,
        "exclude_unset": result.model_dump(mode="json", exclude=exclude, exclude_unset=True),
    }


def copies() -> dict[str, Any]:
    source = Parent.model_validate({"action": "none", "label": "given", "child": {"x": 1}})
    return {
        "source": fields_set(source),
        "copy": fields_set(source.model_copy()),
        "update": fields_set(source.model_copy(update={"count": 5})),
        "deep": fields_set(source.model_copy(deep=True)),
    }


def check_product_models() -> int:
    for package in (api.schemas, api.routers):
        for module in pkgutil.walk_packages(package.__path__, package.__name__ + "."):
            importlib.import_module(module.name)
    models: set[type[BaseModel]] = set()

    def collect(model: type[BaseModel]) -> None:
        for child in model.__subclasses__():
            if child.__module__.startswith(("api.", "core.", "utils.")):
                models.add(child)
            collect(child)

    collect(BaseModel)
    changed = [
        f"{model.__module__}.{model.__name__}" for model in models
        if model.model_config.get("validate_assignment")
        or model.model_config.get("revalidate_instances", "never") != "never"
    ]
    if changed or len(models) < 300:
        raise SystemExit(f"unexpected model settings: {len(models)} models, {changed}")
    return len(models)


def main() -> None:
    count = check_product_models()
    schemas = {name: [run(model, value) for value in values] for name, (model, values) in INPUTS.items()}
    for name, cases in schemas.items():
        locations = [error["loc"] for case in cases for error in case.get("errors", [])]
        # The only expected errors come from the validators, so they have no location.
        if any(locations) or not locations or sum("output" in case for case in cases) < 5:
            raise SystemExit(f"{name}: the inputs do not reach the validators")
    data = {
        "generator": Path(__file__).name, "pydantic": pydantic.VERSION,
        "product_models_without_validate_assignment": count, "schemas": schemas, "copies": copies(),
    }
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    (FIXTURES / "engine" / "schema_fields_set.json").write_text(
        text.replace('},{"input"', '},\n{"input"') + "\n", encoding="utf-8")
    print(count, "product models;", {name: len(cases) for name, cases in schemas.items()})


main()
