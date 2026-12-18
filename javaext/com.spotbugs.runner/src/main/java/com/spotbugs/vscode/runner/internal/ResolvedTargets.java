package com.spotbugs.vscode.runner.internal;

import java.nio.file.Path;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** Ordered analysis paths and source files verified during the same traversal. */
final class ResolvedTargets {
    final List<String> paths;
    private final Map<String, Optional<Path>> verifiedSources;

    ResolvedTargets(Collection<String> paths, Map<String, Optional<Path>> verifiedSources) {
        this.paths = List.copyOf(paths);
        this.verifiedSources = Map.copyOf(verifiedSources);
    }

    Path verifiedSource(String className) {
        if (className == null) return null;
        return verifiedSources.getOrDefault(className, Optional.empty()).orElse(null);
    }

    // Once two inputs disagree, a later match must not restore a preferred file.
    static Optional<Path> mergeVerifiedSource(Optional<Path> first, Optional<Path> next) {
        return first.equals(next) ? first : Optional.empty();
    }

    void mergeSourcesInto(Map<String, Optional<Path>> destination) {
        verifiedSources.forEach((name, source) ->
                destination.merge(name, source, ResolvedTargets::mergeVerifiedSource));
    }
}
