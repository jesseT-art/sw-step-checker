#include <BRep_Tool.hxx>
#include <BRepBndLib.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepCheck_Result.hxx>
#include <BRepGProp.hxx>
#include <Bnd_Box.hxx>
#include <GProp_GProps.hxx>
#include <IFSelect_ReturnStatus.hxx>
#include <Interface_Check.hxx>
#include <Interface_CheckIterator.hxx>
#include <Interface_InterfaceModel.hxx>
#include <STEPCAFControl_Reader.hxx>
#include <STEPControl_Reader.hxx>
#include <Standard_Failure.hxx>
#include <StepBasic_ProductDefinition.hxx>
#include <StepRepr_AssemblyComponentUsage.hxx>
#include <TCollection_AsciiString.hxx>
#include <TCollection_ExtendedString.hxx>
#include <TDF_LabelSequence.hxx>
#include <TDF_Tool.hxx>
#include <TDataStd_Name.hxx>
#include <TDocStd_Document.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <TopoDS_Shape.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>
#include <XSControl_TransferReader.hxx>
#include <XSControl_WorkSession.hxx>

#include <algorithm>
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

namespace {
constexpr int maxEntities = 2'000'000;
constexpr int maxOccurrences = 20'000;
constexpr int maxDepth = 64;
constexpr const char* inputPath = "/audit/input.step";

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
  gp_Pnt center;
  Bnd_Box bounds;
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
    if (depth > maxDepth || active.count(product)) throw std::runtime_error("invalid_product_graph");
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
    result.center = volume.CentreOfMass();
    result.unreadable |= !std::isfinite(result.volume);
    result.nonPositiveVolume = std::isfinite(result.volume) && result.volume <= 0;
  } catch (const Standard_Failure&) {
    result.unreadable = true;
  }
  if (!result.unreadable && (result.invalid || result.open || result.nonPositiveVolume)) {
    BRepBndLib::Add(solid, result.bounds, false);
  }
  return result;
}

bool hasIssue(const SolidFinding& finding) {
  return finding.invalid || finding.open || finding.nonPositiveVolume || finding.unreadable;
}

Health inspectHealth() {
  Health result;
  STEPControl_Reader reader;
  readStep(reader, result.warnings);
  const int roots = reader.NbRootsForTransfer();
  if (!roots || reader.TransferRoots() != roots) result.warnings.insert("root_transfer_incomplete");
  checkTransfer(reader, result.warnings);
  const auto shape = reader.OneShape();
  if (shape.IsNull()) throw std::runtime_error("no_readable_shape");
  result.looseGeometry = looseGeometry(shape);
  TopTools_IndexedMapOfShape solids;
  TopExp::MapShapes(shape, TopAbs_SOLID, solids);
  result.solids = solids.Extent();
  for (int index = 1; index <= result.solids; ++index) {
    auto finding = inspectSolid(solids(index), index);
    if (hasIssue(finding)) result.findings.push_back(std::move(finding));
  }
  return result;
}

std::string labelKey(const TDF_Label& label) {
  TCollection_AsciiString out;
  TDF_Tool::Entry(label, out);
  return out.ToCString();
}

std::string productName(const TDF_Label& label) {
  Handle(TDataStd_Name) name;
  if (!label.FindAttribute(TDataStd_Name::GetID(), name)) return labelKey(label);
  const auto& value = name->Get();
  std::vector<char> buffer(value.LengthOfCString() + 1);
  auto position = buffer.data();
  value.ToUTF8CString(position);
  return buffer.data();
}

void matchFindings(const TopoDS_Shape& located, const std::string& name,
                   std::vector<SolidFinding>& findings) {
  TopTools_IndexedMapOfShape map;
  TopExp::MapShapes(located, TopAbs_SOLID, map);
  for (int i = 1; i <= map.Extent(); ++i) {
    GProp_GProps properties;
    BRepGProp::VolumeProperties(map(i), properties);
    const double mass = properties.Mass();
    const auto center = properties.CentreOfMass();
    for (auto& row : findings) {
      if (!row.unreadable && std::abs(row.volume - mass) <= std::max(1e-6, std::abs(mass) * 1e-8) &&
          row.center.Distance(center) <= 1e-5) {
        Bnd_Box bounds;
        BRepBndLib::Add(map(i), bounds, false);
        if (bounds.IsVoid() || row.bounds.IsVoid() ||
            bounds.CornerMin().Distance(row.bounds.CornerMin()) > 1e-5 ||
            bounds.CornerMax().Distance(row.bounds.CornerMax()) > 1e-5) continue;
        row.partNames.insert(name);
      }
    }
  }
}

Count inspectOccurrences(bool allowCount, std::vector<SolidFinding>& findings) {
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

  std::function<void(const TDF_Label&, const TopLoc_Location&, int)> visit =
    [&](const TDF_Label& occurrence, const TopLoc_Location& parent, int depth) {
      if (depth > maxDepth || ++visited > maxOccurrences) {
        result.warnings.insert("incomplete_traversal");
        return;
      }
      const auto location = parent * tool->GetLocation(occurrence);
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
          visit(children.Value(i), location, depth + 1);
        }
      } else {
        const auto shape = tool->GetShape(definition);
        if (shape.IsNull()) {
          result.warnings.insert("missing_leaf_geometry");
        } else if (allowCount) {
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
        } else {
          matchFindings(shape.Moved(location), productName(definition), findings);
        }
      }
      ancestry.erase(key);
    };

  for (int i = 1; i <= roots.Length() && visited <= maxOccurrences; ++i) {
    visit(roots.Value(i), TopLoc_Location(), 0);
  }
  if (result.assembly != (structure.relations > 0)) result.warnings.insert("unverified_assembly_structure");
  result.singlePart = !result.assembly && roots.Length() == 1 && result.occurrences == 1;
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
    if (healthy || !health.findings.empty()) {
      try {
        count = inspectOccurrences(healthy, health.findings);
      } catch (const std::exception&) {
        count.warnings.insert(healthy ? "incomplete_traversal" : "part_names_unavailable");
      } catch (const Standard_Failure&) {
        count.warnings.insert(healthy ? "incomplete_traversal" : "part_names_unavailable");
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
