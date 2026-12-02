// SPDX-License-Identifier: AGPL-3.0-only
// Tests the destructors that were changed from recursion to loops. They also run after memory has
// run out, where a failed allocation inside one would stop the program instead of being reported.
// Rules, for each kind of tree:
// - When any one allocation fails while the tree is being built, everything is freed exactly once.
// - A tree of 200,000 levels is freed exactly once, and the call stack does not overflow.
// - No destructor allocates memory: every allocation fails while one runs.

#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <memory>
#include <new>

#include "canonical_boundary.h"
#include "clipper2/clipper.h"
#include "svgparser.cpp"  // the selector types are private to this file

namespace {

constexpr std::size_t kUnlimited = std::numeric_limits<std::size_t>::max();
constexpr int kDeep = 200000;
std::size_t allowed = kUnlimited;  // allocations that can still succeed
std::ptrdiff_t live = 0;           // allocations that have not been freed
bool ok = true;

void require(bool condition, const char* name) {
  if (condition) return;
  std::fprintf(stderr, "destructor test failed: %s\n", name);
  ok = false;
}

// Each level has empty children before and after the one that continues, and an empty slot.
// The tree is also moved into a node that already had a child.
auto buildCanonical(int depth) {
  using Node = lumina::canonical::CanonicalNode<long long>;
  Node root;
  Node* node = &root;
  for (int i = 0; i < depth; ++i) {
    node->children.push_back(std::make_unique<Node>());
    node->children.push_back(std::make_unique<Node>());
    node->children.push_back(nullptr);
    node->children.push_back(std::make_unique<Node>());
    node = node->children[i % 2].get();
  }
  Node moved(std::move(root));
  Node assigned;
  assigned.children.push_back(std::make_unique<Node>());
  assigned = std::move(moved);
  return assigned;
}

auto buildPolygons(int depth) {
  auto tree = std::make_unique<Clipper2Lib::PolyTree64>();
  Clipper2Lib::PolyPath64* node = tree.get();
  for (int i = 0; i < depth; ++i) {
    for (int j = 0; j < 3; ++j) node->AddChild(Clipper2Lib::Path64{Clipper2Lib::Point64(i, j)});
    node = node->Child(static_cast<std::size_t>(i % 3));
  }
  return tree;
}

// The selector lists of the parser, including empty selectors and parts.
auto buildSelectors(int depth) {
  using namespace lunasvg;
  using Combinator = SimpleSelector::Combinator;
  PseudoClassSelector inner;
  for (int i = 0; i < depth; ++i) {
    SimpleSelector simple(Combinator::None);
    simple.pseudoClassSelectors.emplace_back();
    simple.pseudoClassSelectors.push_back(std::move(inner));
    simple.pseudoClassSelectors.emplace_back();
    Selector selector;
    selector.emplace_back(Combinator::None);
    selector.push_back(std::move(simple));
    selector.emplace_back(Combinator::None);
    PseudoClassSelector outer;
    outer.subSelectors.emplace_back();
    outer.subSelectors.push_back(std::move(selector));
    outer.subSelectors.emplace_back();
    inner = std::move(outer);
  }
  return inner;
}

template <typename Build>
void check(const char* name, Build build) {
  for (std::size_t limit = 0;; ++limit) {
    const std::ptrdiff_t before = live;
    bool built = false;
    allowed = limit;
    try {
      const auto tree = build(5);
      built = true;
      allowed = 0;
    } catch (const std::bad_alloc&) {
    }
    allowed = kUnlimited;
    require(live == before, name);
    if (built) break;
  }

  const std::ptrdiff_t before = live;
  {
    const auto tree = build(kDeep);
    require(live - before >= kDeep, name);
    allowed = 0;
  }
  allowed = kUnlimited;
  require(live == before, name);
}

}  // namespace

void* operator new(std::size_t size) {
  void* memory = allowed > 0 ? std::malloc(size ? size : 1) : nullptr;
  if (!memory) throw std::bad_alloc();
  if (allowed != kUnlimited) --allowed;
  ++live;
  return memory;
}
void operator delete(void* memory) noexcept {
  if (memory) --live;
  std::free(memory);
}
void operator delete(void* memory, std::size_t) noexcept { operator delete(memory); }

int main() {
  check("CanonicalNode", buildCanonical);
  check("PolyPath64", buildPolygons);
  check("PseudoClassSelector", buildSelectors);

  // Clear() keeps its own node, the parent and the siblings.
  const auto tree = buildPolygons(kDeep);
  allowed = 0;
  tree->Child(0)->Clear();
  const bool subtree = tree->Count() == 3 && tree->Child(0)->Count() == 0 &&
      tree->Child(0)->Polygon().size() == 1 && tree->Child(0)->Parent() == tree.get();
  tree->Clear();
  allowed = kUnlimited;
  require(subtree && tree->Count() == 0, "PolyPath64::Clear");

  if (ok) std::puts("destructor test passed");
  return ok ? 0 : 1;
}
