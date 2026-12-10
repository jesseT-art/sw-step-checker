#include <BRep_Tool.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepCheck_Result.hxx>
#include <BRepGProp.hxx>
#include <GProp_GProps.hxx>
#include <IFSelect_ReturnStatus.hxx>
#include <Interface_Check.hxx>
#include <Interface_CheckIterator.hxx>
#include <Interface_InterfaceModel.hxx>
#include <STEPCAFControl_Reader.hxx>
#include <STEPControl_Reader.hxx>
#include <Standard_Failure.hxx>
#include <StepBasic_ProductDefinition.hxx>
#include <StepData_StepModel.hxx>
#include <StepRepr_AssemblyComponentUsage.hxx>
#include <StepRepr_Representation.hxx>
#include <StepRepr_RepresentationRelationship.hxx>
#include <StepRepr_RepresentationRelationshipWithTransformation.hxx>
#include <StepShape_ManifoldSolidBrep.hxx>
#include <TCollection_AsciiString.hxx>
#include <TCollection_ExtendedString.hxx>
#include <TDF_LabelSequence.hxx>
#include <TDF_Tool.hxx>
#include <TDocStd_Document.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS_Shape.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>
#include <XSControl_TransferReader.hxx>
#include <XSControl_WorkSession.hxx>

#include <cmath>
#include <functional>
#include <iomanip>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include <emscripten/bind.h>
#include <emscripten.h>

namespace {
constexpr int maxEntities = 2'000'000;
constexpr int maxOccurrences = 20'000;
constexpr int maxDepth = 64;
constexpr const char* inputPath = "/audit/input.step";

void progress(int phase, int completed = 0, int total = 0) {
  EM_ASM({
    if (typeof Module['auditProgress'] === 'function') Module['auditProgress']($0, $1, $2);
  }, phase, completed, total);
}

struct ModelStructure {
  int products = 0;
  int relations = 0;
  bool missing = false;
};

struct SolidFinding {
  int index = 0;
  bool invalid = false;
  bool open = false;
  bool nonPositiveVolume = false;
  bool unreadable = false;
  bool shellContainment = false;
  double volume = 0;
  TopoDS_Shape shape;
  std::set<std::string> partNames;
};

struct Health {
  int solids = 0;
  bool looseGeometry = false;
  std::vector<SolidFinding> findings;
  std::set<std::string> warnings;
};

struct Count {
  int occurrences = 0;
  bool assembly = false;
  bool singlePart = false;
  std::set<std::string> warnings;
};

bool hasFailures(Interface_CheckIterator iterator) {
  for (iterator.Start(); iterator.More(); iterator.Next()) {
    if (iterator.Value()->HasFailed()) return true;
  }
  return false;
}

ModelStructure inspectGraph(const Handle(Interface_InterfaceModel)& model) {
  if (model->NbEntities() > maxEntities) throw std::runtime_error("entity_limit");
  using Product = const StepBasic_ProductDefinition*;
  std::unordered_map<Product, std::vector<Product>> edges;
  ModelStructure result;
  for (int i = 1; i <= model->NbEntities(); ++i) {
    const auto& entity = model->Value(i);
    if (entity.IsNull()) {
      result.missing = true;
      continue;
    }
    const std::string type = entity->DynamicType()->Name();
    if (type.find("Extern") != std::string::npos || type.find("Document") != std::string::npos ||
        type.find("ProductDefinitionReference") != std::string::npos) {
      throw std::runtime_error("external_reference");
    }
    if (entity->IsKind(STANDARD_TYPE(StepBasic_ProductDefinition))) ++result.products;
    auto relation = Handle(StepRepr_AssemblyComponentUsage)::DownCast(entity);
    if (relation.IsNull()) continue;
    ++result.relations;
    auto parent = relation->RelatingProductDefinition();
    auto child = relation->RelatedProductDefinition();
    if (parent.IsNull() || child.IsNull()) {
      result.missing = true;
    } else {
      edges[parent.get()].push_back(child.get());
    }
  }

  std::unordered_set<Product> visited, active;
  std::function<void(Product, int)> visit = [&](Product product, int depth) {
    if (depth >= maxDepth || active.count(product)) throw std::runtime_error("invalid_product_graph");
    if (visited.count(product)) return;
    active.insert(product);
    const auto found = edges.find(product);
    if (found != edges.end()) {
      for (auto child : found->second) visit(child, depth + 1);
    }
    active.erase(product);
    visited.insert(product);
  };
  for (const auto& edge : edges) visit(edge.first, 0);
  return result;
}

ModelStructure readStep(STEPControl_Reader& reader, std::set<std::string>& warnings) {
  if (reader.ReadFile(inputPath) != IFSelect_RetDone) throw std::runtime_error("read_failed");
  reader.SetSystemLengthUnit(1.0);
  auto structure = inspectGraph(reader.Model());
  if (structure.missing) warnings.insert("missing_products");
  if (hasFailures(reader.WS()->ModelCheckList())) warnings.insert("model_check_failed");
  return structure;
}

void checkTransfer(const STEPControl_Reader& reader, std::set<std::string>& warnings) {
  if (hasFailures(reader.WS()->TransferReader()->LastCheckList())) warnings.insert("transfer_check_failed");
}

bool looseGeometry(const TopoDS_Shape& shape) {
  return TopExp_Explorer(shape, TopAbs_FACE, TopAbs_SOLID).More() ||
         TopExp_Explorer(shape, TopAbs_EDGE, TopAbs_FACE).More() ||
         TopExp_Explorer(shape, TopAbs_VERTEX, TopAbs_EDGE).More();
}

SolidFinding inspectSolid(const TopoDS_Shape& solid, int index) {
  SolidFinding result;
  result.index = index;
  result.shape = solid;
  try {
    BRepCheck_Analyzer analyzer(solid);
    result.invalid = !analyzer.IsValid();
    if (result.invalid) {
      auto check = analyzer.Result(solid);
      if (!check.IsNull()) {
        for (const auto status : check->Status()) {
          if (status == BRepCheck_SubshapeNotInShape) result.shellContainment = true;
        }
      }
    }
  } catch (const Standard_Failure&) {
    result.unreadable = true;
  }
  try {
    TopExp_Explorer shells(solid, TopAbs_SHELL);
    result.open = !shells.More();
    for (; shells.More(); shells.Next()) result.open |= !BRep_Tool::IsClosed(shells.Current());
    GProp_GProps volume;
    BRepGProp::VolumeProperties(solid, volume);
    result.volume = volume.Mass();
    result.unreadable |= !std::isfinite(result.volume);
    result.nonPositiveVolume = std::isfinite(result.volume) && result.volume <= 0;
  } catch (const Standard_Failure&) {
    result.unreadable = true;
  }
  return result;
}

bool hasIssue(const SolidFinding& finding) {
  return finding.invalid || finding.open || finding.nonPositiveVolume || finding.unreadable;
}

void identifyFindings(const STEPControl_Reader& reader, std::vector<SolidFinding>& findings) {
  using Representation = const StepRepr_Representation*;
  using Definition = const StepRepr_RepresentationItem*;
  std::unordered_map<const TopoDS_TShape*, std::vector<std::size_t>> suspectShapes;
  std::vector<std::set<int>> stepIds(findings.size());
  for (std::size_t i = 0; i < findings.size(); ++i) {
    suspectShapes[findings[i].shape.TShape().get()].push_back(i);
  }

  const auto model = reader.StepModel();
  const auto transfer = reader.WS()->TransferReader();
  std::unordered_map<Definition, std::vector<std::size_t>> suspectDefinitions;
  std::vector<Representation> representations;
  std::unordered_map<Representation, std::vector<Representation>> neighbors;
  for (int i = 1; i <= model->NbEntities(); ++i) {
    const auto& entity = model->Value(i);
    const auto body = Handle(StepShape_ManifoldSolidBrep)::DownCast(entity);
    if (!body.IsNull()) {
      const auto shape = transfer->ShapeResult(body);
      if (shape.IsNull()) continue;
      const auto found = suspectShapes.find(shape.TShape().get());
      if (found == suspectShapes.end()) continue;
      suspectDefinitions.emplace(body.get(), found->second);
      for (const auto defect : found->second) stepIds[defect].insert(model->IdentLabel(body));
      continue;
    }
    const auto representation = Handle(StepRepr_Representation)::DownCast(entity);
    if (!representation.IsNull()) {
      representations.push_back(representation.get());
      continue;
    }
    const auto relation = Handle(StepRepr_RepresentationRelationship)::DownCast(entity);
    if (relation.IsNull() || relation->IsKind(STANDARD_TYPE(StepRepr_RepresentationRelationshipWithTransformation))) continue;
    const auto a = relation->Rep1();
    const auto b = relation->Rep2();
    if (a.IsNull() || b.IsNull()) continue;
    neighbors[a.get()].push_back(b.get());
    neighbors[b.get()].push_back(a.get());
  }

  if (suspectDefinitions.empty()) return;
  for (const auto rep : representations) {
    std::set<std::size_t> involved;
    for (int i = 1; i <= rep->NbItems(); ++i) {
      const auto item = suspectDefinitions.find(rep->ItemsValue(i).get());
      if (item != suspectDefinitions.end()) involved.insert(item->second.begin(), item->second.end());
    }
    if (involved.empty()) continue;
    std::unordered_set<Representation> seen;
    std::vector<Representation> queue = {rep};
    for (std::size_t i = 0; i < queue.size(); ++i) {
      const auto linked = queue[i];
      if (!seen.insert(linked).second) continue;
      const auto name = linked->Name();
      const std::string label = name.IsNull() ? "" : name->ToCString();
      if (!label.empty() && label != "NONE") {
        for (const auto defect : involved) findings[defect].partNames.insert(label);
      }
      const auto next = neighbors.find(linked);
      if (next != neighbors.end()) queue.insert(queue.end(), next->second.begin(), next->second.end());
    }
  }
  for (std::size_t i = 0; i < findings.size(); ++i) {
    if (!findings[i].partNames.empty()) continue;
    for (const int id : stepIds[i]) {
      if (id > 0) findings[i].partNames.insert("STEP #" + std::to_string(id));
    }
  }
}

Health inspectHealth() {
  Health result;
  STEPControl_Reader reader;
  progress(0);
  readStep(reader, result.warnings);
  progress(1);
  const int roots = reader.NbRootsForTransfer();
  if (!roots || reader.TransferRoots() != roots) result.warnings.insert("root_transfer_incomplete");
  checkTransfer(reader, result.warnings);
  const auto shape = reader.OneShape();
  if (shape.IsNull()) throw std::runtime_error("no_readable_shape");
  result.looseGeometry = looseGeometry(shape);
  TopTools_IndexedMapOfShape solids;
  TopExp::MapShapes(shape, TopAbs_SOLID, solids);
  result.solids = solids.Extent();
  progress(2, 0, result.solids);
  for (int index = 1; index <= result.solids; ++index) {
    auto finding = inspectSolid(solids(index), index);
    if (hasIssue(finding)) result.findings.push_back(std::move(finding));
    if (index % 8 == 0 || index == result.solids) progress(2, index, result.solids);
  }
  if (!result.findings.empty()) {
    progress(3);
    try {
      identifyFindings(reader, result.findings);
    } catch (const std::exception&) {
      result.warnings.insert("part_names_unavailable");
    } catch (const Standard_Failure&) {
      result.warnings.insert("part_names_unavailable");
    }
  }
  return result;
}

std::string labelKey(const TDF_Label& label) {
  TCollection_AsciiString out;
  TDF_Tool::Entry(label, out);
  return out.ToCString();
}

Count inspectOccurrences() {
  progress(4);
  Count result;
  STEPCAFControl_Reader reader;
  reader.SetNameMode(true);
  reader.SetColorMode(false);
  reader.SetLayerMode(false);
  auto& base = reader.ChangeReader();
  const auto structure = readStep(base, result.warnings);
  if (!structure.products) result.warnings.insert("missing_products");
  const Handle(TDocStd_Document) document = new TDocStd_Document(TCollection_ExtendedString("BinXCAF"));
  XCAFDoc_DocumentTool::SetLengthUnit(document, 0.001);
  if (!reader.Transfer(document)) result.warnings.insert("root_transfer_incomplete");
  checkTransfer(base, result.warnings);
  auto tool = XCAFDoc_DocumentTool::ShapeTool(document->Main());
  TDF_LabelSequence roots;
  tool->GetFreeShapes(roots);
  std::set<std::string> ancestry;
  std::unordered_map<std::string, bool> definitionValid;
  int visited = 0;

  std::function<void(const TDF_Label&, int)> visit =
    [&](const TDF_Label& occurrence, int depth) {
      if (depth > maxDepth || ++visited > maxOccurrences) {
        result.warnings.insert("incomplete_traversal");
        return;
      }
      if (visited % 20 == 0) progress(5, visited);
      TDF_Label definition = occurrence;
      if (tool->IsReference(occurrence) && !tool->GetReferredShape(occurrence, definition)) {
        result.warnings.insert("missing_products");
        return;
      }
      if (definition.IsNull() || tool->IsExternRef(definition)) {
        result.warnings.insert("missing_products");
        return;
      }
      const auto key = labelKey(definition);
      if (!ancestry.insert(key).second) {
        result.warnings.insert("invalid_product_graph");
        return;
      }
      if (tool->IsAssembly(definition)) {
        result.assembly = true;
        TDF_LabelSequence children;
        tool->GetComponents(definition, children, false);
        if (!children.Length()) result.warnings.insert("incomplete_traversal");
        for (int i = 1; i <= children.Length() && visited <= maxOccurrences; ++i) {
          visit(children.Value(i), depth + 1);
        }
      } else {
        const auto shape = tool->GetShape(definition);
        if (shape.IsNull()) {
          result.warnings.insert("missing_leaf_geometry");
        } else {
          auto cached = definitionValid.find(key);
          if (cached == definitionValid.end()) {
            TopTools_IndexedMapOfShape solids;
            TopExp::MapShapes(shape, TopAbs_SOLID, solids);
            bool valid = solids.Extent() > 0 && !looseGeometry(shape);
            for (int i = 1; valid && i <= solids.Extent(); ++i) {
              valid = !hasIssue(inspectSolid(solids(i), i));
            }
            cached = definitionValid.emplace(key, valid).first;
          }
          if (cached->second) ++result.occurrences;
          else result.warnings.insert("missing_leaf_geometry");
        }
      }
      ancestry.erase(key);
    };

  for (int i = 1; i <= roots.Length() && visited <= maxOccurrences; ++i) {
    visit(roots.Value(i), 0);
  }
  if (result.assembly != (structure.relations > 0)) result.warnings.insert("unverified_assembly_structure");
  result.singlePart = roots.Length() == 1 && result.occurrences == 1;
  return result;
}

std::string json(const std::string& value) {
  std::ostringstream out;
  out << '"';
  for (const unsigned char c : value) {
    if (c == '"' || c == '\\') out << '\\' << c;
    else if (c < 32) out << "\\u00" << std::hex << std::setfill('0') << std::setw(2) << int(c);
    else out << c;
  }
  out << '"';
  return out.str();
}

std::string json(const std::set<std::string>& values) {
  std::string out = "[";
  for (const auto& value : values) {
    if (out.size() > 1) out += ',';
    out += json(value);
  }
  return out + ']';
}

std::string module3() {
  try {
    auto health = inspectHealth();
    const bool failure = !health.solids || health.looseGeometry || !health.findings.empty();
    const bool healthy = !failure && health.warnings.empty();
    Count count;
    if (healthy) {
      try {
        count = inspectOccurrences();
      } catch (const std::exception&) {
        count.warnings.insert("incomplete_traversal");
      } catch (const Standard_Failure&) {
        count.warnings.insert("incomplete_traversal");
      }
    }
    const bool complete = healthy && count.warnings.empty() && count.assembly && count.occurrences > 1;
    const bool singlePart = count.singlePart && count.warnings.empty();
    std::ostringstream out;
    out << std::boolalpha << std::setprecision(16)
        << "{\"solids\":" << health.solids << ",\"loose\":" << health.looseGeometry
        << ",\"healthStatus\":" << json(failure ? "fail" : healthy ? "pass" : "review")
        << ",\"warnings\":" << json(health.warnings)
        << ",\"countWarnings\":" << json(count.warnings)
        << ",\"countStatus\":" << json(!healthy ? "blocked" : complete ? "ready" : singlePart ? "part" : "review")
        << ",\"occurrences\":" << count.occurrences << ",\"defects\":[";
    for (std::size_t i = 0; i < health.findings.size(); ++i) {
      const auto& row = health.findings[i];
      if (i) out << ',';
      out << "{\"id\":" << row.index << ",\"invalid\":" << row.invalid
          << ",\"open\":" << row.open << ",\"nonPositiveVolume\":" << row.nonPositiveVolume
          << ",\"unreadable\":" << row.unreadable << ",\"shellContainment\":" << row.shellContainment
          << ",\"volume\":";
      if (row.unreadable) out << "null";
      else out << row.volume;
      out << ",\"parts\":" << json(row.partNames) << '}';
    }
    out << "]}";
    return out.str();
  } catch (const Standard_Failure&) {
    return "{\"error\":\"kernel_error\"}";
  } catch (const std::exception& error) {
    return "{\"error\":" + json(error.what()) + "}";
  }
}
} // namespace

EMSCRIPTEN_BINDINGS(step_audit_engine) {
  emscripten::function("module3", &module3);
}
