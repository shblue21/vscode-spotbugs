package com.spotbugs.vscode.runner.internal.command;

import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;

import javax.xml.XMLConstants;
import javax.xml.stream.XMLInputFactory;
import javax.xml.stream.XMLStreamConstants;
import javax.xml.stream.XMLStreamException;
import javax.xml.stream.XMLStreamReader;

import com.spotbugs.vscode.runner.api.AnalysisReportSummary;
import com.spotbugs.vscode.runner.api.BugInfo.LocationOrigin;
import com.spotbugs.vscode.runner.internal.SourcePathPolicy;
import com.spotbugs.vscode.runner.internal.command.AbstractCommandAction.ActionContext;
import com.spotbugs.vscode.runner.internal.command.AbstractCommandAction.CommandActionException;

/** Read the producer's values without reconstructing BugInstances against local detectors. */
final class SpotBugsXmlReader {
    static final class Report {
        final List<ImportedBug> bugs = new ArrayList<>();
        final List<String> missingClasses = new ArrayList<>();
        AnalysisReportSummary summary;
        boolean incomplete;
    }

    private static final class ImportedBug {
        String type;
        Integer rank;
        Integer cweId;
        String priority;
        String category;
        String abbrev;
        String message;
        String longMessage;
        String shortDescription;
        String instanceHash;
        String className;
        String methodName;
        String methodSignature;
        String fieldName;
        String sourceFile;
        String realSourcePath;
        Integer startLine;
        Integer endLine;
        LocationOrigin locationOrigin;
    }

    private final XMLStreamReader xml;
    private final ActionContext context;

    private SpotBugsXmlReader(XMLStreamReader xml, ActionContext context) {
        this.xml = xml;
        this.context = context;
    }

    static Report read(InputStream input, ActionContext context) throws XMLStreamException, CommandActionException {
        XMLInputFactory factory = XMLInputFactory.newDefaultFactory();
        factory.setProperty(XMLInputFactory.SUPPORT_DTD, false);
        factory.setProperty(XMLInputFactory.IS_SUPPORTING_EXTERNAL_ENTITIES, false);
        factory.setProperty(XMLConstants.ACCESS_EXTERNAL_DTD, "");
        XMLStreamReader xml = factory.createXMLStreamReader(input);
        try {
            return new SpotBugsXmlReader(xml, context).readCollection();
        } finally {
            xml.close();
        }
    }

    private Report readCollection() throws XMLStreamException, CommandActionException {
        if (!nextChild() || !"BugCollection".equals(xml.getLocalName())) {
            throw new XMLStreamException("Expected BugCollection");
        }
        Report report = new Report();
        while (nextChild()) {
            switch (xml.getLocalName()) {
                case "file":
                    // The Maven site report groups findings by file and omits native locations and errors.
                    throw new CommandActionException("UNSUPPORTED_XML_REPORT",
                            "Open the native SpotBugs XML report (spotbugsXml.xml) instead of the Maven site report.");
                case "BugInstance":
                    String type = attribute("type");
                    if (type == null || type.isBlank()) throw new XMLStreamException("Missing bug type");
                    if (isDeadBug()) {
                        skipElement();
                    } else {
                        report.bugs.add(readBug(type));
                    }
                    break;
                case "Errors":
                    readErrors(report);
                    break;
                case "FindBugsSummary":
                    report.summary = readSummary();
                    skipElement();
                    break;
                default:
                    skipElement();
            }
        }
        // Consume the trailer so malformed input cannot publish a partial report.
        while (xml.hasNext()) next();
        return report;
    }

    // SpotBugs records the last affected version only for ended bugs. Version zero counts.
    private boolean isDeadBug() throws XMLStreamException {
        String last = attribute("last");
        if (last == null) return false;

        try {
            long lastVersion = Long.parseLong(last);
            if (lastVersion == -1) return false;

            String first = attribute("first");
            if (lastVersion < 0 || (first != null && Long.parseLong(first) > lastVersion)) {
                throw new XMLStreamException("Invalid bug history range");
            }
            return true;
        } catch (NumberFormatException e) {
            throw new XMLStreamException("Invalid bug history version", e);
        }
    }

    private ImportedBug readBug(String type) throws XMLStreamException, CommandActionException {
        ImportedBug bug = new ImportedBug();
        bug.type = type;
        bug.rank = positiveInt("rank");
        bug.cweId = positiveInt("cweid");
        bug.priority = priority();
        bug.category = attribute("category");
        bug.abbrev = attribute("abbrev");
        bug.instanceHash = attribute("instanceHash");

        LocationCandidate direct = new LocationCandidate();
        AnnotationCandidate method = new AnnotationCandidate();
        AnnotationCandidate field = new AnnotationCandidate();
        AnnotationCandidate clazz = new AnnotationCandidate();
        while (nextChild()) {
            switch (xml.getLocalName()) {
                case "ShortMessage":
                    bug.shortDescription = xml.getElementText();
                    break;
                case "LongMessage":
                    bug.longMessage = xml.getElementText();
                    break;
                case "Class":
                    readAnnotation(clazz, LocationOrigin.PRIMARY_CLASS);
                    break;
                case "Method":
                    readAnnotation(method, LocationOrigin.PRIMARY_METHOD);
                    break;
                case "Field":
                    readAnnotation(field, LocationOrigin.PRIMARY_FIELD);
                    break;
                case "SourceLine":
                    if (primary() || attribute("start") != null || attribute("end") != null) {
                        direct.consider(LocationOrigin.DIRECT_SOURCE_LINE, preference("SOURCE_LINE"), null);
                    }
                    skipElement();
                    break;
                default:
                    skipElement();
            }
        }
        bug.message = bug.longMessage;
        if (bug.message == null || bug.message.isBlank()) bug.message = bug.shortDescription;
        if (bug.message == null || bug.message.isBlank()) bug.message = bug.type;
        bug.className = clazz.owner;
        bug.methodName = method.name;
        bug.methodSignature = method.signature;
        bug.fieldName = field.name;

        LocationCandidate location = firstLocation(direct, method.location, field.location, clazz.location);
        if (location == null) return bug;
        bug.locationOrigin = location.origin;
        bug.realSourcePath = location.path;
        if (location.path != null) {
            bug.sourceFile = location.path.substring(location.path.lastIndexOf('/') + 1);
            bug.startLine = location.start;
            bug.endLine = location.end;
        }
        return bug;
    }

    private void readAnnotation(AnnotationCandidate candidate, LocationOrigin origin)
            throws XMLStreamException, CommandActionException {
        String owner = attribute("classname");
        Preference preference = preference(xml.getLocalName().toUpperCase(Locale.ROOT));
        if (!candidate.accept(preference, owner, attribute("name"), attribute("signature"))) {
            skipElement();
            return;
        }
        boolean hasSource = false;
        while (nextChild()) {
            if ("SourceLine".equals(xml.getLocalName())
                    && candidate.location.consider(origin, preference, owner)) {
                hasSource = true;
            }
            skipElement();
        }
        candidate.finishAnnotation(hasSource);
    }

    // Declaration order determines priority, highest first.
    private enum Preference {
        PRIMARY,
        DEFAULT,
        OTHER
    }

    private boolean primary() {
        return "true".equals(attribute("primary"));
    }

    private Preference preference(String kind) {
        if (primary()) return Preference.PRIMARY;
        String role = attribute("role");
        return role == null || role.equals(kind + "_DEFAULT") ? Preference.DEFAULT : Preference.OTHER;
    }

    // An ambiguous source is still a location. Only an absent source permits fallback.
    private static LocationCandidate firstLocation(LocationCandidate... candidates) {
        for (LocationCandidate candidate : candidates) {
            if (candidate.origin != null) return candidate;
        }
        return null;
    }

    /** Select the annotation before inspecting its children, even when it has no SourceLine. */
    private final class AnnotationCandidate {
        Preference preference;
        String owner;
        String name;
        String signature;
        boolean conflictingMembers;
        boolean missingSource;
        LocationCandidate location = new LocationCandidate();

        boolean accept(Preference incoming, String declaringClass, String memberName, String descriptor) {
            int comparison = preference == null ? -1 : incoming.compareTo(preference);
            if (comparison > 0) return false;
            if (comparison < 0) {
                if (preference != null) location = new LocationCandidate();
                conflictingMembers = false;
                missingSource = false;
                preference = incoming;
                owner = declaringClass;
                name = memberName;
                signature = descriptor;
            } else if (!Objects.equals(owner, declaringClass) || !Objects.equals(name, memberName)
                    || !Objects.equals(signature, descriptor)) {
                // Different members can still agree on a source file.
                conflictingMembers = true;
                owner = null;
                name = null;
                signature = null;
            }
            return true;
        }

        void finishAnnotation(boolean hasSource) {
            missingSource |= !hasSource;
            // Only repeated annotations of the same member can supply a missing location.
            if (conflictingMembers && missingSource) location.discardPath();
        }
    }

    /** Keep only the best tier. Ties retain the file or range only where all candidates agree. */
    private final class LocationCandidate {
        LocationOrigin origin;
        Preference preference;
        String path;
        Integer start;
        Integer end;

        /** Returns true if the source participates in selection, even when its path is ambiguous. */
        boolean consider(LocationOrigin source, Preference incoming, String owner) {
            if ("true".equals(attribute("synthetic"))) return false;
            int comparison = preference == null ? -1 : incoming.compareTo(preference);
            if (comparison > 0) return false;

            String candidate = sourcePath(owner);
            Integer first = positiveInt("start");
            Integer last = attribute("end") == null ? first : positiveInt("end");
            if (first == null || last == null || last < first) {
                first = null;
                last = null;
            }
            if (comparison < 0) {
                origin = source;
                preference = incoming;
                path = candidate;
                start = first;
                end = last;
            } else if (!Objects.equals(path, candidate)) {
                discardPath();
            } else if (!Objects.equals(start, first) || !Objects.equals(end, last)) {
                start = null;
                end = null;
            }
            return true;
        }

        void discardPath() {
            path = null;
            start = null;
            end = null;
        }
    }

    private String sourcePath(String owner) {
        String name = SourcePathPolicy.sourceFileName(attribute("sourcefile"));
        String type = attribute("classname");
        if (name == null || name.equals("<Unknown>") || type == null || type.isBlank()
                || (owner != null && !owner.equals(type))) return null;

        String prefix = type.substring(0, type.lastIndexOf('.') + 1).replace('.', '/');
        String reported = attribute("sourcepath");
        String expected = SourcePathPolicy.relativeSourcePath(prefix + name);
        return reported == null || reported.equals(expected) ? expected : null;
    }

    private void readErrors(Report report) throws XMLStreamException, CommandActionException {
        report.incomplete |= positiveInt("errors") != null || positiveInt("missingClasses") != null;
        while (nextChild()) {
            if ("MissingClass".equals(xml.getLocalName())) {
                report.incomplete = true;
                report.missingClasses.add(xml.getElementText());
            } else {
                if ("Error".equals(xml.getLocalName())) report.incomplete = true;
                skipElement();
            }
        }
    }

    private AnalysisReportSummary readSummary() {
        Integer size = nonNegativeInt("total_size");
        Integer classes = nonNegativeInt("total_classes");
        Integer packages = nonNegativeInt("num_packages");
        if (size == null || classes == null || packages == null) return null;
        return new AnalysisReportSummary(size, classes, packages);
    }

    private String priority() {
        String value = attribute("priority");
        if (value == null) return null;
        switch (value) {
            case "1": return "High";
            case "2": return "Medium";
            case "3": return "Low";
            case "4": return "Experimental";
            case "5": return "Ignore";
            default: return "Unknown";
        }
    }

    private Integer positiveInt(String name) {
        Integer value = nonNegativeInt(name);
        return value != null && value > 0 ? value : null;
    }

    private Integer nonNegativeInt(String name) {
        String value = attribute(name);
        if (value == null) return null;
        try {
            int number = Integer.parseInt(value);
            return number >= 0 ? number : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    private String attribute(String name) {
        return xml.getAttributeValue(XMLConstants.NULL_NS_URI, name);
    }

    private int next() throws XMLStreamException, CommandActionException {
        context.checkCanceled("ANALYSIS_CANCELLED");
        int event = xml.next();
        if (event == XMLStreamConstants.DTD) throw new XMLStreamException("Unexpected DTD");
        return event;
    }

    // Callers consume each child through its closing tag.
    private boolean nextChild() throws XMLStreamException, CommandActionException {
        while (xml.hasNext()) {
            int event = next();
            if (event == XMLStreamConstants.START_ELEMENT) {
                if (xml.getNamespaceURI() == null) return true;
                // Ignore extension elements and their entire subtree, including unqualified children.
                skipElement();
            }
            if (event == XMLStreamConstants.END_ELEMENT) return false;
        }
        return false;
    }

    private void skipElement() throws XMLStreamException, CommandActionException {
        int depth = 1;
        while (depth > 0) {
            int event = next();
            if (event == XMLStreamConstants.START_ELEMENT) depth++;
            if (event == XMLStreamConstants.END_ELEMENT) depth--;
        }
    }
}
