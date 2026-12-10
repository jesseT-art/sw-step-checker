#include <BRep_Tool.hxx>
#include <Message_ProgressIndicator.hxx>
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
#include <StepBasic_ProductDefinitionFormation.hxx>
#include <StepBasic_Product.hxx>
#include <StepRepr_ProductDefinitionShape.hxx>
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
#include <memory>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include <emscripten/bind.h>
#include <emscripten.h>

namespace {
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
  std::vector<std::string> orphanNames;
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
  int faces = 0, edges = 0, vertices = 0;
  std::set<std::string> orphanNames;
  std::vector<SolidFinding> findings;
  std::set<std::string> warnings;
};

struct Count {
  int occurrences = 0;
  int leaves = 0;
  std::set<std::string> looseParts;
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
  using Product = const StepBasic_ProductDefinition*;
  std::unordered_map<Product, std::vector<Product>> edges;
  ModelStructure result;
  std::vector<Product> products;
  std::unordered_set<Product> attached;
  for (int i = 1; i <= model->NbEntities(); ++i) {
    const auto& entity = model->Value(i);
    if (entity.IsNull()) {
      result.missing = true;
      continue;
    }
    const std::string_view type = entity->DynamicType()->Name();
    if (type.find("Extern") != std::string::npos || type.find("Document") != std::string::npos ||
        type.find("ProductDefinitionReference") != std::string::npos) {
      throw std::runtime_error("external_reference");
    }
    const auto pd=Handle(StepBasic_ProductDefinition)::DownCast(entity);
    if (!pd.IsNull()) { ++result.products; products.push_back(pd.get()); }
    const auto pds=Handle(StepRepr_ProductDefinitionShape)::DownCast(entity);
    if (!pds.IsNull()) {
      const auto defined=pds->Definition().ProductDefinition();
      if (!defined.IsNull()) attached.insert(defined.get());
    }
    auto relation = Handle(StepRepr_AssemblyComponentUsage)::DownCast(entity);
    if (relation.IsNull()) continue;
    ++result.relations;
    auto parent = relation->RelatingProductDefinition();
    auto child = relation->RelatedProductDefinition();
    if (parent.IsNull() || child.IsNull()) {
      result.missing = true;
    } else {
      edges[parent.get()].push_back(child.get());
      attached.insert(parent.get()); attached.insert(child.get());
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
  for (const auto pd : products) {
    if (attached.count(pd) || pd->Formation().IsNull()) continue;
    const auto product=pd->Formation()->OfProduct();
    if (!product.IsNull() && !product->Name().IsNull()) result.orphanNames.emplace_back(product->Name()->ToCString());
  }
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

int independentCount(const TopoDS_Shape& shape, TopAbs_ShapeEnum type, TopAbs_ShapeEnum parent) {
  TopTools_IndexedMapOfShape unique;
  for (TopExp_Explorer it(shape,type,parent); it.More(); it.Next()) unique.Add(it.Current());
  return unique.Extent();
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

class TransferProgress final : public Message_ProgressIndicator {
protected:
  void Show(const Message_ProgressScope&, const Standard_Boolean) override {
    const int percent = static_cast<int>(GetPosition() * 100.0);
    if (percent > lastPercent) {
      lastPercent = percent;
      progress(1, percent, 100);
    }
  }
private:
  int lastPercent = -1;
};

Health inspectHealth(STEPControl_Reader& reader) {
  Health result;
  progress(0);
  const auto structure=readStep(reader, result.warnings);
  result.orphanNames.insert(structure.orphanNames.begin(),structure.orphanNames.end());
  progress(1);
  const int roots = reader.NbRootsForTransfer();
  Handle(TransferProgress) indicator = new TransferProgress();
  if (!roots || reader.TransferRoots(indicator->Start()) != roots) result.warnings.insert("root_transfer_incomplete");
  checkTransfer(reader, result.warnings);
  const auto shape = reader.OneShape();
  if (shape.IsNull()) throw std::runtime_error("no_readable_shape");
  result.faces = independentCount(shape, TopAbs_FACE, TopAbs_SOLID);
  result.edges = independentCount(shape, TopAbs_EDGE, TopAbs_FACE);
  result.vertices = independentCount(shape, TopAbs_VERTEX, TopAbs_EDGE);
  result.looseGeometry = result.faces || result.edges || result.vertices;
  TopTools_IndexedMapOfShape solids;
  TopExp::MapShapes(shape, TopAbs_SOLID, solids);
  result.solids = solids.Extent();
  progress(2, 0, result.solids);
  for (int index = 1; index <= result.solids; ++index) {
    auto finding = inspectSolid(solids(index), index);
    if (hasIssue(finding)) result.findings.push_back(std::move(finding));
    if (index % 8 == 0 || index == result.solids) progress(2, index, result.solids);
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
    const auto& shape = map(i);
    Bnd_Box bounds;
    BRepBndLib::Add(shape, bounds, false);
    if (bounds.IsVoid()) continue;
    const auto lower = bounds.CornerMin();
    const auto upper = bounds.CornerMax();
    std::vector<SolidFinding*> nearby;
    for (auto& row : findings) {
      if (!row.unreadable && !row.bounds.IsVoid() &&
          lower.Distance(row.bounds.CornerMin()) <= 1e-5 &&
          upper.Distance(row.bounds.CornerMax()) <= 1e-5) nearby.push_back(&row);
    }
    if (nearby.empty()) continue;
    GProp_GProps properties;
    BRepGProp::VolumeProperties(shape, properties);
    const double mass = properties.Mass();
    const auto center = properties.CentreOfMass();
    for (const auto row : nearby) {
      if (std::abs(row->volume - mass) <= std::max(1e-6, std::abs(mass) * 1e-8) &&
          row->center.Distance(center) <= 1e-5) row->partNames.insert(name);
    }
  }
}

Count inspectOccurrences(bool allowCount, std::vector<SolidFinding>& findings,
                         const Handle(XSControl_WorkSession)& session = {}) {
  progress(allowCount ? 4 : 3);
  Count result;
  auto reader = session.IsNull() ? STEPCAFControl_Reader() : STEPCAFControl_Reader(session, false);
  reader.SetNameMode(true);
  reader.SetColorMode(false);
  reader.SetLayerMode(false);
  auto& base = reader.ChangeReader();
  const auto structure = session.IsNull() ? readStep(base, result.warnings) : inspectGraph(base.Model());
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
      if (allowCount && visited % 20 == 0) progress(5, visited);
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
        } else {
          ++result.leaves;
          if (!allowCount) {
            if (looseGeometry(shape)) result.looseParts.insert(productName(definition));
            if (!findings.empty()) matchFindings(shape.Moved(location),productName(definition),findings);
            ancestry.erase(key);
            return;
          }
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

  int assemblyRoots=0;
  for (int i=1; i<=roots.Length(); ++i) if(tool->IsAssembly(roots.Value(i))) ++assemblyRoots;
  if (assemblyRoots>1) result.warnings.insert("multiple_assembly_roots");
  for (int i = 1; i <= roots.Length() && visited <= maxOccurrences; ++i) {
    if (assemblyRoots && !tool->IsAssembly(roots.Value(i))) continue;
    visit(roots.Value(i), TopLoc_Location(), 0);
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

std::string analyzeModel(bool healthOnly) {
  try {
    auto reader = std::make_unique<STEPControl_Reader>();
    auto health = inspectHealth(*reader);
    const bool failure = health.looseGeometry || (!health.solids && health.warnings.empty()) ||
      std::any_of(health.findings.begin(), health.findings.end(), [](const SolidFinding& row) {
        return row.invalid || row.open || row.nonPositiveVolume;
      });
    const bool healthy = !failure && health.findings.empty() && health.warnings.empty();
    Count count;
    if (!healthOnly && healthy) {
      try {
        count = inspectOccurrences(true, health.findings, reader->WS());
      } catch (const std::exception&) {
        count.warnings.insert("incomplete_traversal");
      } catch (const Standard_Failure&) {
        count.warnings.insert("incomplete_traversal");
      }
      reader.reset();
      if (!count.warnings.empty() || !count.occurrences) {
        try {
          count = inspectOccurrences(true, health.findings);
        } catch (const std::exception&) {
          count.warnings.insert("incomplete_traversal");
        } catch (const Standard_Failure&) {
          count.warnings.insert("incomplete_traversal");
        }
      }
    } else if (!healthOnly) {
      try {
        count=inspectOccurrences(false,health.findings,reader->WS());
      } catch (...) { count.warnings.insert("incomplete_traversal"); }
      reader.reset();
      const bool missingNames=std::any_of(health.findings.begin(),health.findings.end(),
        [](const SolidFinding& row){ return !row.unreadable && row.partNames.empty(); });
      if (!count.leaves || !count.warnings.empty() || missingNames) {
        try { count=inspectOccurrences(false,health.findings); }
        catch (...) { count.warnings.insert("incomplete_traversal"); }
      }
    }
    const bool complete = healthy && count.warnings.empty() && count.assembly && count.occurrences > 1;
    const bool singlePart = count.singlePart && count.warnings.empty();
    std::ostringstream out;
    out << std::boolalpha << std::setprecision(16)
        << "{\"solids\":" << health.solids << ",\"loose\":" << health.looseGeometry
        << ",\"orphanNames\":" << json(health.orphanNames)
        << ",\"independentFaces\":" << health.faces << ",\"independentEdges\":" << health.edges
        << ",\"independentVertices\":" << health.vertices << ",\"looseParts\":" << json(count.looseParts)
        << ",\"installed\":" << (!healthOnly && count.warnings.empty() && health.warnings.empty() && count.assembly && count.leaves ? std::to_string(count.leaves) : "null")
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
std::string module3() { return analyzeModel(false); }
std::string checkPart() { return analyzeModel(true); }
} // namespace

EMSCRIPTEN_BINDINGS(step_audit_engine) {
  emscripten::function("module3", &module3);
  emscripten::function("checkPart", &checkPart);
}
