package com.spotbugs.vscode.runner.internal;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.SubMonitor;
import org.eclipse.jdt.core.ICompilationUnit;
import org.eclipse.jdt.core.IProblemRequestor;
import org.eclipse.jdt.core.IType;
import org.eclipse.jdt.core.JavaModelException;
import org.eclipse.jdt.core.WorkingCopyOwner;
import org.eclipse.jdt.core.compiler.IProblem;
import org.eclipse.jdt.core.dom.AST;
import org.eclipse.jdt.core.dom.ASTParser;
import org.eclipse.jdt.core.dom.ASTVisitor;
import org.eclipse.jdt.core.dom.Annotation;
import org.eclipse.jdt.core.dom.ArrayInitializer;
import org.eclipse.jdt.core.dom.CompilationUnit;
import org.eclipse.jdt.core.dom.Expression;
import org.eclipse.jdt.core.dom.IAnnotationBinding;
import org.eclipse.jdt.core.dom.IMethodBinding;
import org.eclipse.jdt.core.dom.ITypeBinding;
import org.eclipse.jdt.core.dom.IVariableBinding;
import org.eclipse.jdt.core.dom.MemberValuePair;
import org.eclipse.jdt.core.dom.MethodDeclaration;
import org.eclipse.jdt.core.dom.NormalAnnotation;
import org.eclipse.jdt.core.dom.SingleMemberAnnotation;
import org.eclipse.jdt.core.dom.StringLiteral;
import org.eclipse.jdt.core.dom.rewrite.ASTRewrite;
import org.eclipse.jface.text.BadLocationException;
import org.eclipse.jface.text.Document;
import org.eclipse.text.edits.InsertEdit;
import org.eclipse.text.edits.MultiTextEdit;
import org.eclipse.text.edits.TextEdit;

import edu.umd.cs.findbugs.BugPattern;
import edu.umd.cs.findbugs.DetectorFactoryCollection;

/** Computes a single document edit against the supplied editor snapshot. Never changes the JDT buffer. */
public final class SuppressionEditPlanner {
    private static final String ANNOTATION = "edu.umd.cs.findbugs.annotations.SuppressFBWarnings";
    private static final String MATCH_TYPE = "edu.umd.cs.findbugs.annotations.SuppressMatchType";
    private final String declaringClassName;
    private final String methodName;
    private final String methodSignature;
    private final String bugType;

    public SuppressionEditPlanner(String declaringClassName, String methodName, String methodSignature, String bugType) {
        this.declaringClassName = declaringClassName;
        this.methodName = methodName;
        this.methodSignature = methodSignature;
        this.bugType = bugType;
    }

    public Plan prepare(Path path, String source, String reason, IProgressMonitor monitor)
            throws IOException, JavaModelException, BadLocationException {
        ICompilationUnit unit = CompilationUnitInputMaterializer.findUniqueSourceUnit(path, monitor);
        if (unit == null) return null;
        var project = unit.getJavaProject();
        IType annotation = project.findType(ANNOTATION, monitor);
        if (annotation == null || !annotation.isAnnotation()) return null;

        boolean supportsExact = annotation.getMethod("matchType", new String[0]).exists();
        return prepare(unit, parse(unit, source, monitor), source, supportsExact, reason, monitor);
    }

    Plan prepare(ICompilationUnit unit, CompilationUnit ast, String source, boolean supportsExact,
            String reason, IProgressMonitor monitor) throws BadLocationException, JavaModelException {
        Document document = new Document(source);
        Plan plan = plan(ast, document, unit.getJavaProject().getOptions(true), supportsExact, reason);
        if (plan == null) return null;
        return validateEdit(unit, document.get(), monitor) ? plan : null;
    }

    private boolean validateEdit(ICompilationUnit unit, String source, IProgressMonitor monitor) throws JavaModelException {
        var owner = new ValidationOwner();
        var progress = SubMonitor.convert(IProgressMonitor.nullSafe(monitor).slice(0), 2);
        try {
            ICompilationUnit copy = unit.getWorkingCopy(owner, progress.split(1));
            copy.getBuffer().setContents(source);
            CompilationUnit ast = copy.reconcile(AST.getJLSLatest(), ICompilationUnit.FORCE_PROBLEM_DETECTION,
                    owner, progress.split(1));
            return ast != null && hasSuppression(findMethod(ast));
        } finally {
            try {
                // Cancellation can leave a registered copy even if getWorkingCopy never returned.
                ICompilationUnit registered = unit.findWorkingCopy(owner);
                if (registered != null) registered.discardWorkingCopy();
            } finally {
                progress.done();
            }
        }
    }

    private static CompilationUnit parse(ICompilationUnit unit, String source, IProgressMonitor monitor) {
        ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
        parser.setProject(unit.getJavaProject());
        parser.setUnitName(unit.getPath().toString());
        parser.setSource(source.toCharArray());
        parser.setResolveBindings(true);
        IProgressMonitor parseMonitor = IProgressMonitor.nullSafe(monitor).slice(0);
        try {
            return (CompilationUnit) parser.createAST(parseMonitor);
        } finally {
            parseMonitor.done();
        }
    }

    private Plan plan(CompilationUnit ast, Document document, Map<String, String> options,
            boolean supportsExact, String reason) throws BadLocationException {
        MethodDeclaration method = findMethod(ast);
        if (method == null) return null;
        var core = DetectorFactoryCollection.instance().getCorePlugin().getBugPatterns();
        BugPattern selected = core.stream().filter(p -> p.getType().equals(bugType)).findFirst().orElse(null);
        if (selected == null || "US".equals(selected.getAbbrev())) return null;

        Annotation existing = null;
        for (Object modifier : method.modifiers()) {
            if (!(modifier instanceof Annotation)) continue;
            Annotation annotation = (Annotation) modifier;
            ITypeBinding binding = annotation.resolveTypeBinding();
            if (binding == null || binding.isRecovered()) return null;
            if (ANNOTATION.equals(binding.getQualifiedName())) {
                if (existing != null) return null;
                existing = annotation;
            }
        }

        boolean exact = supportsExact;
        String justification = null;
        List<String> values = new ArrayList<>();
        if (existing != null) {
            IAnnotationBinding binding = existing.resolveAnnotationBinding();
            if (binding == null || binding.isRecovered()) return null;
            String matchType = supportedMatchType(binding);
            if (matchType == null) return null;
            exact = "EXACT".equals(matchType);

            Object previous = memberValue(binding, "justification");
            if (!(previous instanceof String)) return null;
            justification = (String) previous;
            Object patterns = memberValue(binding, "value");
            if (!(patterns instanceof Object[])) return null;
            for (Object item : (Object[]) patterns) {
                if (!(item instanceof String)) return null;
                values.add((String) item);
            }
            // An omitted or empty list already suppresses all warnings.
            if (values.isEmpty() || covered(selected, values, exact)) return null;
        }

        boolean reuse = justification != null && !justification.isBlank();
        if (!reuse && existing instanceof NormalAnnotation) {
            // Replacing a blank constant or compound expression could discard user code or comments.
            Expression previous = memberExpression((NormalAnnotation) existing, "justification");
            if (previous != null && !(previous instanceof StringLiteral)) return null;
        }
        if (!reuse && reason == null) {
            // Check the proposed annotation before asking for a reason. Never return this draft edit.
            createEdit(method, existing, "", exact, document, options);
            return Plan.needsJustification();
        }
        List<String> additional = exact ? List.of() : core.stream()
                .filter(p -> !p.getType().equals(bugType) && !"US".equals(p.getAbbrev()))
                .filter(p -> matches(p, bugType, false) && !covered(p, values, false))
                .map(BugPattern::getType).sorted().collect(Collectors.toList());

        Map<String, Object> edit = createEdit(method, existing, reuse ? null : reason, exact, document, options);
        return Plan.ready(edit, reuse ? justification : null, additional, exact);
    }

    private static boolean hasSuppression(MethodDeclaration method) {
        if (method == null) return false;
        for (Object modifier : method.modifiers()) {
            if (!(modifier instanceof Annotation)) continue;
            ITypeBinding binding = ((Annotation) modifier).resolveTypeBinding();
            if (binding != null && !binding.isRecovered() && ANNOTATION.equals(binding.getQualifiedName())) return true;
        }
        return false;
    }

    private static String supportedMatchType(IAnnotationBinding binding) {
        Object mode = memberValue(binding, "matchType");
        if (mode == null) return "DEFAULT";
        if (!(mode instanceof IVariableBinding)) return null;
        String name = ((IVariableBinding) mode).getName();
        return "DEFAULT".equals(name) || "EXACT".equals(name) ? name : null;
    }

    private static Object memberValue(IAnnotationBinding binding, String name) {
        for (var pair : binding.getAllMemberValuePairs()) {
            if (name.equals(pair.getName())) return pair.getValue();
        }
        return null;
    }

    private Map<String, Object> createEdit(MethodDeclaration method, Annotation existing, String reason,
            boolean exact, Document document, Map<String, String> options) throws BadLocationException {
        ASTRewrite rewrite = ASTRewrite.create(method.getAST());
        if (existing == null) {
            insertAnnotation(rewrite, method, reason, exact);
        } else {
            mergeAnnotation(rewrite, existing, reason);
        }

        TextEdit edit = rewrite.rewriteAST(document, options);
        if (existing instanceof SingleMemberAnnotation) {
            edit = expandShorthand(rewrite, (SingleMemberAnnotation) existing, edit, reason);
        }

        int offset = edit.getOffset();
        int length = edit.getLength();
        edit.apply(document, TextEdit.UPDATE_REGIONS);
        String replacement = document.get(edit.getOffset(), edit.getLength());
        return Map.of("offset", offset, "length", length, "newText", replacement);
    }

    private static TextEdit expandShorthand(ASTRewrite rewrite, SingleMemberAnnotation annotation,
            TextEdit valueEdit, String reason) {
        // Use the same range as ASTRewrite so comments stay attached to the original value.
        var range = rewrite.getExtendedSourceRangeComputer().computeSourceRange(annotation.getValue());
        int start = range.getStartPosition();
        String escaped = literal(annotation.getAST(), reason).getEscapedValue();
        MultiTextEdit edits = new MultiTextEdit();
        edits.addChild(new InsertEdit(start, "value = "));
        edits.addChild(valueEdit);
        edits.addChild(new InsertEdit(start + range.getLength(), ", justification = " + escaped));
        return edits;
    }

    private static boolean covered(BugPattern pattern, List<String> values, boolean exact) {
        return values.stream().anyMatch(value -> matches(pattern, value, exact));
    }

    private static boolean matches(BugPattern pattern, String value, boolean exact) {
        // WarningSuppressor also matches categories and abbreviations in both modes.
        if (exact) {
            return pattern.getType().equals(value) || pattern.getCategory().equals(value)
                    || pattern.getAbbrev().equals(value);
        }
        return pattern.getType().startsWith(value) || pattern.getCategory().equalsIgnoreCase(value)
                || pattern.getAbbrev().equalsIgnoreCase(value);
    }

    private MethodDeclaration findMethod(CompilationUnit ast) {
        for (var problem : ast.getProblems()) {
            if (problem.isError()) return null;
        }
        List<MethodDeclaration> matches = new ArrayList<>();
        ast.accept(new ASTVisitor() {
            @Override
            public boolean visit(MethodDeclaration node) {
                if (node.isConstructor() || !node.getName().getIdentifier().equals(methodName)) return false;
                IMethodBinding binding = node.resolveBinding();
                if (binding == null || binding.isRecovered()) return false;
                ITypeBinding declaring = binding.getDeclaringClass();
                if (declaring == null || declaring.isLocal() || declaring.isAnonymous()
                        || !declaringClassName.equals(declaring.getBinaryName())) return false;
                StringBuilder descriptor = new StringBuilder("(");
                for (ITypeBinding parameter : binding.getParameterTypes()) {
                    appendDescriptor(descriptor, parameter);
                }
                appendDescriptor(descriptor.append(')'), binding.getReturnType());
                if (methodSignature.contentEquals(descriptor)) matches.add(node);
                return false;
            }
        });
        return matches.size() == 1 ? matches.get(0) : null;
    }

    private static void appendDescriptor(StringBuilder descriptor, ITypeBinding type) {
        String binary = type.getErasure().getBinaryName().replace('.', '/');
        if (type.isPrimitive() || type.isArray()) descriptor.append(binary);
        else descriptor.append('L').append(binary).append(';');
    }

    @SuppressWarnings("unchecked")
    private void insertAnnotation(ASTRewrite rewrite, MethodDeclaration method, String reason, boolean exact) {
        AST ast = method.getAST();
        NormalAnnotation annotation = ast.newNormalAnnotation();
        annotation.setTypeName(ast.newName(ANNOTATION));
        annotation.values().add(pair(ast, "value", literal(ast, bugType)));
        annotation.values().add(pair(ast, "justification", literal(ast, reason)));
        if (exact) annotation.values().add(pair(ast, "matchType", ast.newName(MATCH_TYPE + ".EXACT")));
        rewrite.getListRewrite(method, MethodDeclaration.MODIFIERS2_PROPERTY).insertFirst(annotation, null);
    }

    private void mergeAnnotation(ASTRewrite rewrite, Annotation existing, String reason) {
        if (existing instanceof SingleMemberAnnotation) {
            appendValue(rewrite, ((SingleMemberAnnotation) existing).getValue());
            return;
        }

        NormalAnnotation annotation = (NormalAnnotation) existing;
        appendValue(rewrite, memberExpression(annotation, "value"));
        if (reason == null) return;

        AST ast = annotation.getAST();
        Expression previous = memberExpression(annotation, "justification");
        if (previous == null) {
            rewrite.getListRewrite(annotation, NormalAnnotation.VALUES_PROPERTY)
                    .insertLast(pair(ast, "justification", literal(ast, reason)), null);
        } else {
            rewrite.set(previous, StringLiteral.ESCAPED_VALUE_PROPERTY, literal(ast, reason).getEscapedValue(), null);
        }
    }

    private static Expression memberExpression(NormalAnnotation annotation, String name) {
        for (Object item : annotation.values()) {
            MemberValuePair member = (MemberValuePair) item;
            if (name.equals(member.getName().getIdentifier())) return member.getValue();
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    private void appendValue(ASTRewrite rewrite, Expression value) {
        AST ast = value.getAST();
        StringLiteral added = literal(ast, bugType);
        if (value instanceof ArrayInitializer) {
            rewrite.getListRewrite(value, ArrayInitializer.EXPRESSIONS_PROPERTY).insertLast(added, null);
        } else {
            ArrayInitializer array = ast.newArrayInitializer();
            array.expressions().add(rewrite.createCopyTarget(value));
            array.expressions().add(added);
            rewrite.replace(value, array, null);
        }
    }

    private static MemberValuePair pair(AST ast, String name, Expression value) {
        MemberValuePair pair = ast.newMemberValuePair();
        pair.setName(ast.newSimpleName(name));
        pair.setValue(value);
        return pair;
    }

    private static StringLiteral literal(AST ast, String value) {
        StringLiteral literal = ast.newStringLiteral();
        literal.setLiteralValue(value);
        return literal;
    }

    // Reconcile needs an active problem requestor to resolve bindings.
    // Validation reads problems from the returned AST.
    private static final class ValidationOwner extends WorkingCopyOwner implements IProblemRequestor {
        @Override public IProblemRequestor getProblemRequestor(ICompilationUnit unit) { return this; }
        @Override public boolean isActive() { return true; }
        @Override public void acceptProblem(IProblem problem) {}
        @Override public void beginReporting() {}
        @Override public void endReporting() {}
    }

    public static final class Plan {
        final List<Map<String, Object>> edits;
        final String existingJustification;
        final List<String> additionalPatternTypes;
        final String matchType;
        final boolean requiresJustification;

        private Plan(List<Map<String, Object>> edits, String existingJustification,
                List<String> additionalPatternTypes, String matchType, boolean requiresJustification) {
            this.edits = edits;
            this.existingJustification = existingJustification;
            this.additionalPatternTypes = additionalPatternTypes;
            this.matchType = matchType;
            this.requiresJustification = requiresJustification;
        }

        private static Plan needsJustification() {
            return new Plan(List.of(), null, List.of(), null, true);
        }

        private static Plan ready(Map<String, Object> edit, String justification, List<String> additional, boolean exact) {
            return new Plan(List.of(edit), justification, additional, exact ? "EXACT" : "DEFAULT", false);
        }
    }
}
