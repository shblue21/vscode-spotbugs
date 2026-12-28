package com.spotbugs.vscode.runner.internal.command;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.core.JavaCore;
import org.eclipse.jdt.core.dom.AST;
import org.eclipse.jdt.core.dom.ASTParser;
import org.eclipse.jdt.core.dom.CompilationUnit;
import org.eclipse.jdt.core.dom.TypeDeclaration;

import com.google.gson.JsonObject;

/** Optional check for a top-level Java method reported in a linked JAR. */
final class JarMethodCheck {
    private final String method;
    private final int line;

    private JarMethodCheck(String method, int line) {
        this.method = method;
        this.line = line;
    }

    static JarMethodCheck parse(JsonObject request) {
        var method = request.getAsJsonPrimitive("method");
        var line = request.getAsJsonPrimitive("line");
        if (method == null || !method.isString() || method.getAsString().isBlank()
                || line == null || !line.isNumber()) throw new IllegalArgumentException();
        int number = line.getAsBigDecimal().intValueExact();
        if (number <= 0) throw new IllegalArgumentException();
        return new JarMethodCheck(method.getAsString(), number);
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
        CompilationUnit unit = parseSource(text, monitor);
        for (var problem : unit.getProblems()) {
            if (problem.isError()) return false;
        }
        String prefix = unit.getPackage() == null ? ""
                : unit.getPackage().getName().getFullyQualifiedName().replace('.', '/') + "/";
        for (Object node : unit.types()) {
            if (!(node instanceof TypeDeclaration)) continue;
            TypeDeclaration type = (TypeDeclaration) node;
            if (relativePath.equals(prefix + type.getName().getIdentifier() + ".java")) {
                return inDifferentMethod(unit, type);
            }
        }
        return false;
    }

    private static CompilationUnit parseSource(String text, IProgressMonitor monitor) {
        ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
        var options = new HashMap<String, String>();
        JavaCore.setComplianceOptions(JavaCore.latestSupportedJavaVersion(), options);
        parser.setCompilerOptions(options);
        parser.setSource(text.toCharArray());
        IProgressMonitor child = IProgressMonitor.nullSafe(monitor).slice(0);
        try {
            return (CompilationUnit) parser.createAST(child);
        } finally {
            child.done();
        }
    }

    private boolean inDifferentMethod(CompilationUnit unit, TypeDeclaration type) {
        boolean inOtherMethod = false;
        for (var declaration : type.getMethods()) {
            if (declaration.isConstructor()) continue;
            // Line tables can drift. A same-named declaration anywhere in the type wins.
            if (method.equals(declaration.getName().getIdentifier())) return false;
            var body = declaration.getBody();
            if (body == null) continue;
            int start = unit.getLineNumber(body.getStartPosition());
            int end = unit.getLineNumber(body.getStartPosition() + body.getLength() - 1);
            if (start > 0 && start <= line && line <= end) inOtherMethod = true;
        }
        return inOtherMethod;
    }
}
