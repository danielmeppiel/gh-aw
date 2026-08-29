//go:build !integration

package workflow

import (
	"reflect"
	"testing"
)

func TestCollectExplicitlyDisabledTools(t *testing.T) {
	tools := map[string]any{
		"bash":       false,
		"edit":       true,
		"github":     false,
		"web-fetch":  nil,
		"custom-mcp": map[string]any{"command": "server"},
	}
	expected := map[string]struct{}{"bash": {}, "github": {}}
	if actual := collectExplicitlyDisabledTools(tools); !reflect.DeepEqual(actual, expected) {
		t.Fatalf("collectExplicitlyDisabledTools() = %#v, want %#v", actual, expected)
	}
}

func TestBuildCopilotSDKToolConfigPreservesTriState(t *testing.T) {
	tests := []struct {
		name         string
		workflowData *WorkflowData
		args         []string
		capabilities copilotSDKToolCapabilities
		permissions  []string
		disabled     []string
	}{
		{
			name: "absent tools remain unavailable",
			workflowData: &WorkflowData{
				EngineConfig: &EngineConfig{CopilotSDK: true},
				Tools:        map[string]any{},
				ParsedTools:  NewTools(map[string]any{}),
			},
			capabilities: copilotSDKToolCapabilities{},
			permissions:  []string{"read"},
		},
		{
			name: "explicit false remains distinguishable from absence",
			workflowData: &WorkflowData{
				EngineConfig: &EngineConfig{CopilotSDK: true},
				Tools: map[string]any{
					"bash":      false,
					"edit":      false,
					"web-fetch": false,
					"github":    false,
					"cli-proxy": false,
				},
				ParsedTools: NewTools(map[string]any{
					"bash":      false,
					"edit":      false,
					"web-fetch": false,
					"github":    false,
					"cli-proxy": false,
				}),
				BashDisabled: true,
				ExplicitlyDisabledTools: map[string]struct{}{
					"bash": {}, "cli-proxy": {}, "edit": {}, "github": {}, "web-fetch": {},
				},
			},
			capabilities: copilotSDKToolCapabilities{},
			permissions:  []string{"read"},
			disabled:     []string{"bash", "cli-proxy", "edit", "github", "web-fetch"},
		},
		{
			name: "enabled tools map to permissions and capabilities",
			workflowData: &WorkflowData{
				EngineConfig: &EngineConfig{CopilotSDK: true},
				Tools: map[string]any{
					"bash":       []any{"*"},
					"edit":       true,
					"web-fetch":  nil,
					"web-search": nil,
					"github":     map[string]any{},
					"cli-proxy":  true,
				},
				ParsedTools: NewTools(map[string]any{
					"bash":       []any{"*"},
					"edit":       true,
					"web-fetch":  nil,
					"web-search": nil,
					"github":     map[string]any{},
					"cli-proxy":  true,
				}),
			},
			args: []string{
				"--allow-tool", "write",
				"--allow-tool", "web_fetch",
				"--allow-tool", "shell",
				"--allow-tool", "github",
			},
			capabilities: copilotSDKToolCapabilities{
				Bash: true, Edit: true, WebFetch: true, WebSearch: true, MCP: true, CLIProxy: true,
			},
			permissions: []string{"github", "read", "shell", "web_fetch", "write"},
		},
		{
			name: "empty bash allowlist is explicitly disabled",
			workflowData: &WorkflowData{
				EngineConfig: &EngineConfig{CopilotSDK: true},
				Tools:        map[string]any{"bash": []any{}},
				ParsedTools:  NewTools(map[string]any{"bash": []any{}}),
				BashDisabled: true,
			},
			capabilities: copilotSDKToolCapabilities{},
			permissions:  []string{"read"},
			disabled:     []string{"bash"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			config := buildCopilotSDKToolConfig(tt.workflowData, tt.args)
			if config.Version != copilotSDKToolConfigVersion {
				t.Fatalf("Version = %d, want %d", config.Version, copilotSDKToolConfigVersion)
			}
			if !reflect.DeepEqual(config.Capabilities, tt.capabilities) {
				t.Errorf("Capabilities = %#v, want %#v", config.Capabilities, tt.capabilities)
			}
			if !reflect.DeepEqual(config.Permissions.AllowedTools, tt.permissions) {
				t.Errorf("AllowedTools = %#v, want %#v", config.Permissions.AllowedTools, tt.permissions)
			}
			if !reflect.DeepEqual(config.ExplicitlyDisabledTools, tt.disabled) {
				t.Errorf("ExplicitlyDisabledTools = %#v, want %#v", config.ExplicitlyDisabledTools, tt.disabled)
			}
		})
	}
}

func TestBuildCopilotSDKToolConfigJSONOnlyForSDKMode(t *testing.T) {
	workflowData := &WorkflowData{
		EngineConfig: &EngineConfig{CopilotSDK: false},
		Tools:        map[string]any{"edit": true},
	}
	if actual := buildCopilotSDKToolConfigJSON(workflowData, []string{"--allow-tool", "write"}); actual != "" {
		t.Fatalf("buildCopilotSDKToolConfigJSON() = %q, want empty string outside SDK mode", actual)
	}
}
