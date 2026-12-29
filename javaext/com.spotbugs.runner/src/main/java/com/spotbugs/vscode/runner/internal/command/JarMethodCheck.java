package com.spotbugs.vscode.runner.internal.command;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.OperationCanceledException;
import org.eclipse.jdt.core.JavaCore;
import org.eclipse.jdt.core.dom.AST;
import org.eclipse.jdt.core.dom.ASTNode;
import org.eclipse.jdt.core.dom.ASTParser;
import org.eclipse.jdt.core.dom.CompilationUnit;
import org.eclipse.jdt.core.dom.MethodDeclaration;
import org.eclipse.jdt.core.dom.TypeDeclaration;

import com.google.gson.JsonObject;

/** Rejects a source only when every reported method location conflicts with its declarations. */
final class JarMethodCheck {
    private final List<MethodLocation> locations;

    private JarMethodCheck(List<MethodLocation> locations) {
        this.locations = locations;
    }

    static JarMethodCheck parse(JsonObject request) {
        var checks = request.getAsJsonArray("checks");
        if (checks == null || checks.size() == 0) throw new IllegalArgumentException();
        List<MethodLocation> locations = new ArrayList<>(checks.size());
        for (var check : checks) {
            var item = check.getAsJsonObject();
            var method = item.getAsJsonPrimitive("method");
            var line = item.getAsJsonPrimitive("line");
            if (method == null || !method.isString() || method.getAsString().isBlank()
                    || line == null || !line.isNumber()) throw new IllegalArgumentException();
            int number = line.getAsBigDecimal().intValueExact();
            if (number <= 0) throw new IllegalArgumentException();
            locations.add(new MethodLocation(method.getAsString(), number));
        }
        return new JarMethodCheck(locations);
    }

    boolean conflictsWith(Path candidate, String relativePath, IProgressMonitor monitor) {
        if (!relativePath.endsWith(".java")) return false;
        String text;
        try {
            text = Files.readString(candidate);
        } catch (IOException ignored) {
            // Unreadable or non-UTF-8 source gives no evidence against the match.
            return false;
        }
        if (text.startsWith("\uFEFF")) text = text.substring(1);
        CompilationUnit unit = parseSource(text, candidate, monitor);
        for (var problem : unit.getProblems()) {
            if (problem.isError()) return false;
        }
        String prefix = unit.getPackage() == null ? ""
                : unit.getPackage().getName().getFullyQualifiedName().replace('.', '/') + "/";
        var types = unit.types();
        for (Object node : types) {
            if (!(node instanceof TypeDeclaration)) continue;
            TypeDeclaration type = (TypeDeclaration) node;
            if (!relativePath.equals(prefix + type.getName().getIdentifier() + ".java")) continue;

            // Include later top-level types, but ignore trailing comments and whitespace.
            var lastType = (ASTNode) types.get(types.size() - 1);
            int lastTypeEndLine = endLine(unit, lastType);
            var methods = type.getMethods();
            for (var location : locations) {
                if (monitor != null && monitor.isCanceled()) throw new OperationCanceledException();
                if (!location.conflictsWith(unit, methods, lastTypeEndLine)) return false;
            }
            return true;
        }
        return false;
    }

    private static CompilationUnit parseSource(String text, Path candidate, IProgressMonitor monitor) {
        ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
        var options = new HashMap<String, String>();
        JavaCore.setComplianceOptions(JavaCore.latestSupportedJavaVersion(), options);
        parser.setCompilerOptions(options);
        parser.setSource(text.toCharArray());
        // Preserve the selected path so Lombok can resolve directory-specific lombok.config files.
        parser.setUnitName(candidate.toUri().toString());
        IProgressMonitor child = IProgressMonitor.nullSafe(monitor).slice(0);
        try {
            return (CompilationUnit) parser.createAST(child);
        } finally {
            child.done();
        }
    }

    private static int endLine(CompilationUnit unit, ASTNode node) {
        return unit.getLineNumber(node.getStartPosition() + node.getLength() - 1);
    }

    private static final class MethodLocation {
        private final String method;
        private final int line;

        MethodLocation(String method, int line) {
            this.method = method;
            this.line = line;
        }

        private boolean conflictsWith(CompilationUnit unit, MethodDeclaration[] methods, int lastTypeEndLine) {
            boolean inOtherMethod = false;
            for (var declaration : methods) {
                if (declaration.isConstructor()) continue;
                // Line tables can drift. A same-named declaration anywhere in the type wins.
                if (method.equals(declaration.getName().getIdentifier())) return false;
                var body = declaration.getBody();
                if (body == null) continue;
                int start = unit.getLineNumber(body.getStartPosition());
                int end = endLine(unit, body);
                if (start > 0 && start <= line && line <= end) inOtherMethod = true;
            }
            return inOtherMethod || (lastTypeEndLine > 0 && line > lastTypeEndLine);
        }
    }
}
