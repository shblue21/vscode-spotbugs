package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.util.Map;

import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.Gson;
import com.google.gson.JsonParser;

public class PrepareSuppressionActionTest {
    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    private final PrepareSuppressionAction action = new PrepareSuppressionAction();

    @Test
    public void refusesToEditMethodsOwnedByAnotherClass() throws Exception {
        String path = folder.newFile("Example.java").getAbsolutePath();
        String finding = new Gson().toJson(Map.of("className", "demo.Example", "methodClassName", "demo.Other",
                "methodName", "run", "methodSignature", "()V", "type", "NP_ALWAYS_NULL"));
        var args = new Object[] { path, "class Example {}", finding };
        var response = JsonParser.parseString(action.execute(args, null)).getAsJsonObject();
        assertTrue(response.getAsJsonArray("results").isEmpty());
        assertTrue(response.getAsJsonArray("errors").isEmpty());
    }

    @Test
    public void rejectsMalformedInputAndHonorsCancellation() throws Exception {
        String path = folder.newFile("Example.java").getAbsolutePath();
        var args = new Object[] { path, "class Example {}", "{\"methodClassName\": 1}" };
        var monitor = new NullProgressMonitor();
        assertEquals("INVALID_ARGUMENT", errorCode(action.execute(args, monitor)));
        monitor.setCanceled(true);
        assertEquals("ANALYSIS_CANCELLED", errorCode(action.execute(args, monitor)));
    }

    private static String errorCode(String response) {
        return JsonParser.parseString(response).getAsJsonObject().getAsJsonArray("errors")
                .get(0).getAsJsonObject().get("code").getAsString();
    }
}
