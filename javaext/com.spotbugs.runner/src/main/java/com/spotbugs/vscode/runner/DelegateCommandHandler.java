package com.spotbugs.vscode.runner;

import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;

import com.google.gson.Gson;
import com.spotbugs.vscode.runner.api.CommandResponse;
import com.spotbugs.vscode.runner.internal.command.AbstractCommandAction;
import com.spotbugs.vscode.runner.internal.command.ImportXmlReportAction;
import com.spotbugs.vscode.runner.internal.command.PluginInventoryAction;
import com.spotbugs.vscode.runner.internal.command.PrepareSuppressionAction;
import com.spotbugs.vscode.runner.internal.command.ProjectSettingsAction;
import com.spotbugs.vscode.runner.internal.command.ReadEclipseSettingsAction;
import com.spotbugs.vscode.runner.internal.command.ResolveProjectSourcesAction;
import com.spotbugs.vscode.runner.internal.command.RunAnalysisAction;

public class DelegateCommandHandler implements IDelegateCommandHandler {

    private final Map<String, AbstractCommandAction> actions;
    private static final Gson GSON = new Gson();

    public DelegateCommandHandler() {
        this.actions = initialiseActions();
    }

    @Override
    public Object executeCommand(String commandId, List<Object> arguments, IProgressMonitor monitor) {
        AbstractCommandAction action = actions.get(commandId);
        if (action == null) {
            return GSON.toJson(CommandResponse.error("UNKNOWN_COMMAND", "Command not recognized"));
        }
        Object[] args = arguments != null ? arguments.toArray() : new Object[0];
        try {
            return action.execute(args, monitor);
        } catch (Exception e) {
            return GSON.toJson(CommandResponse.error("COMMAND_FAILED", "Command failed"));
        }
    }

    private Map<String, AbstractCommandAction> initialiseActions() {
        Map<String, AbstractCommandAction> map = new HashMap<>();
        register(map, new RunAnalysisAction(RunAnalysisAction.Command.SOURCES));
        register(map, new RunAnalysisAction(RunAnalysisAction.Command.ARTIFACTS));
        register(map, new PluginInventoryAction());
        register(map, new ProjectSettingsAction());
        register(map, new ResolveProjectSourcesAction());
        register(map, new ImportXmlReportAction());
        register(map, new ReadEclipseSettingsAction());
        register(map, new PrepareSuppressionAction());
        return Collections.unmodifiableMap(map);
    }

    private static void register(Map<String, AbstractCommandAction> map, AbstractCommandAction action) {
        map.put(action.id(), action);
    }
}
