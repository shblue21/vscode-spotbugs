package com.spotbugs.vscode.runner.internal;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CancellationException;

import org.apache.bcel.classfile.ClassParser;
import org.apache.bcel.classfile.JavaClass;
import org.eclipse.core.resources.IFile;
import org.eclipse.core.resources.IResource;
import org.eclipse.core.resources.IWorkspaceRoot;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.core.IClasspathEntry;
import org.eclipse.jdt.core.ICompilationUnit;
import org.eclipse.jdt.core.IJavaProject;
import org.eclipse.jdt.core.IRegion;
import org.eclipse.jdt.core.IType;
import org.eclipse.jdt.core.JavaCore;
import org.eclipse.jdt.core.JavaModelException;

/** Use only classes generated for one JDT compilation unit in the selected output. */
final class CompilationUnitInputMaterializer {
    List<String> resolveTargets(String path, File output, IProgressMonitor monitor) throws IOException {
        Path source = Path.of(path);
        if (!Files.isRegularFile(source)) return List.of();
        Path outputDir = output.toPath().toRealPath();
        try {
            ICompilationUnit unit = findUniqueUnit(source, outputDir, true, monitor);
            if (unit == null || unit.hasUnsavedChanges()) return List.of();

            IRegion region = JavaCore.newRegion();
            region.add(unit);
            List<Path> generatedClasses = new ArrayList<>();
            for (IResource resource : JavaCore.getGeneratedResources(region, false)) {
                checkCanceled(monitor);
                IPath location = resource.getLocation();
                if (location == null || !resource.getName().endsWith(".class")) return List.of();
                Path file = location.toFile().toPath();
                if (!Files.isRegularFile(file)) return List.of();
                generatedClasses.add(file.toRealPath());
            }
            return verifiedTargets(unit, source.getFileName().toString(), outputDir,
                    generatedClasses, monitor);
        } catch (JavaModelException e) {
            throw new IOException(e);
        }
    }

    static ICompilationUnit findUniqueUnit(Path source, Path outputDir, boolean requireBuildState,
            IProgressMonitor monitor)
            throws JavaModelException, IOException {
        return lookup(source, Objects.requireNonNull(outputDir), requireBuildState, monitor);
    }

    static ICompilationUnit findUniqueSourceUnit(Path source, IProgressMonitor monitor)
            throws JavaModelException, IOException {
        return lookup(source, null, false, monitor);
    }

    private static ICompilationUnit lookup(Path source, Path requiredOutput, boolean requireBuildState,
            IProgressMonitor monitor) throws JavaModelException, IOException {
        IWorkspaceRoot workspace = ResourcesPlugin.getWorkspace().getRoot();
        ICompilationUnit match = null;
        for (IFile file : workspace.findFilesForLocationURI(source.toUri())) {
            checkCanceled(monitor);
            IJavaProject project = JavaCore.create(file.getProject());
            IClasspathEntry owner = project.findContainingClasspathEntry(file);
            if (owner == null
                    || owner.getEntryKind() != IClasspathEntry.CPE_SOURCE
                    || (requireBuildState && !project.hasBuildState())) {
                continue;
            }

            if (requiredOutput != null) {
                IPath output = owner.getOutputLocation();
                IResource outputResource = workspace.findMember(output != null ? output : project.getOutputLocation());
                IPath outputLocation = outputResource == null ? null : outputResource.getLocation();
                if (outputLocation == null || !Files.isSameFile(requiredOutput, outputLocation.toFile().toPath())) {
                    continue;
                }
            }

            ICompilationUnit unit = JavaCore.createCompilationUnitFrom(file);
            if (unit == null || !unit.exists()) continue;
            if (match != null) return null;
            match = unit;
        }
        return match;
    }

    // A later external build can reuse a JDT output path for a different source file.
    // Reject the whole unit rather than publishing a partial analysis.
    List<String> verifiedTargets(ICompilationUnit unit, String sourceName, Path outputDir,
            List<Path> generatedClasses, IProgressMonitor monitor) throws IOException, JavaModelException {
        IType[] declaredTypes = unit.getAllTypes();
        if (declaredTypes.length == 0) return List.of();

        // JDT's last build can predate a newly declared member class.
        Set<String> topLevelTypes = new HashSet<>();
        for (IType type : declaredTypes) {
            String typeName = type.getFullyQualifiedName();
            if (type.getDeclaringType() == null) topLevelTypes.add(typeName);
            Path expectedClass = outputDir.resolve(typeName.replace('.', '/') + ".class");
            if (!generatedClasses.contains(expectedClass)) return List.of();
        }

        List<String> targets = new ArrayList<>();
        for (Path target : generatedClasses) {
            checkCanceled(monitor);
            if (!target.startsWith(outputDir)) return List.of();
            JavaClass bytecode = new ClassParser(target.toString()).parse();
            String compiledSource = SourcePathPolicy.sourceFileName(bytecode.getSourceFileName());
            if (!sourceName.equals(compiledSource)) return List.of();

            // Same-named files can share an output. Local and anonymous classes are absent from getAllTypes().
            if (!bytecode.isNested() && !topLevelTypes.contains(bytecode.getClassName())) {
                return List.of();
            }
            targets.add(target.toString());
        }
        Collections.sort(targets);
        return targets;
    }

    private static void checkCanceled(IProgressMonitor monitor) {
        if (monitor != null && monitor.isCanceled()) throw new CancellationException("Command cancelled");
    }
}
