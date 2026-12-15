package agent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"axiom.local/agent/internal/artifactstore"
	"axiom.local/agent/internal/coretools"
	"axiom.local/agent/internal/domain"
	"axiom.local/agent/internal/storage"
)

func TestConversationInputsAreReadableDurableAndFailClosed(t *testing.T) {
	ctx := context.Background()
	dir, workspace, projectDir := t.TempDir(), t.TempDir(), t.TempDir()
	store, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := store.Close(); err != nil {
			t.Error(err)
		}
	}()
	owner, err := store.EnsureLocalWorkspaceOwner(ctx)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if err := store.UpsertProvider(ctx, domain.Provider{ID: "p", UserID: owner, Name: "Test", Kind: "openai", BaseURL: "https://example.invalid", Model: "test", CreatedAt: now, UpdatedAt: now}, []byte{}, []byte{}); err != nil {
		t.Fatal(err)
	}
	project := domain.Project{ID: "proj", UserID: owner, Name: "outside default workspace", Workdir: projectDir, CreatedAt: now, UpdatedAt: now}
	if err := store.CreateProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	for _, c := range []domain.Conversation{
		{ID: "plain", UserID: owner, ProviderID: "p", Title: "Plain", CreatedAt: now, UpdatedAt: now},
		{ID: "project", UserID: owner, ProviderID: "p", ProjectID: project.ID, Title: "Project", CreatedAt: now, UpdatedAt: now},
	} {
		if err := store.CreateConversation(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	artifacts, err := artifactstore.New(dir, store)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("unique attachment contents\n")
	hash := sha256.Sum256(data)
	item, err := artifacts.StoreFromReader(ctx, owner, "notes.txt", "text/plain", "conversation-input", int64(len(data)), hex.EncodeToString(hash[:]), bytes.NewReader(data), now)
	if err != nil {
		t.Fatal(err)
	}
	service := &Service{store: store, artifacts: artifacts, workspaceRoot: workspace}
	prompts := map[string]string{}
	for _, target := range []struct{ id, root string }{{"plain", workspace}, {"project", projectDir}} {
		prompt, err := service.PrepareConversationInputs(ctx, owner, target.id, "inspect", []string{item.ID, item.ID})
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(executionTaskInputDir(filepath.Join(target.root, ".o-task-inputs"), "conversation-"+target.id), taskInputName(item.ID, item.FileName))
		if strings.Count(prompt, item.SHA256) != 1 || !strings.Contains(prompt, path) {
			t.Fatalf("prompt lacks unique verified binding: %s", prompt)
		}
		// Consume through the actual Agent fs_read tool in the selected workspace.
		readable := false
		for _, tool := range coretools.GetCoreTools(target.root) {
			if tool.Definition.Function.Name != "fs_read" {
				continue
			}
			args, _ := json.Marshal(map[string]any{"path": path})
			result, err := tool.Handler(ctx, args)
			if err != nil {
				t.Fatal(err)
			}
			encoded, _ := json.Marshal(result)
			readable = bytes.Contains(encoded, []byte("unique attachment contents"))
		}
		if !readable {
			t.Fatal("Agent cannot read staged attachment")
		}
		if err := store.QueueAgentInput(ctx, owner, domain.InboxInput{ID: "input-" + target.id, ConversationID: target.id, Content: prompt, CreatedAt: now}); err != nil {
			t.Fatal(err)
		}
		prompts[target.id] = prompt
	}
	// Missing/foreign IDs are resolved before any staging or dispatch.
	bad, err := service.PrepareConversationInputs(ctx, owner, "plain", "inspect", []string{item.ID, "missing"})
	if err == nil || bad != "" {
		t.Fatal("missing attachment yielded usable prompt")
	}
	before, err := store.QueuedAgentInputs(ctx, owner, "plain")
	if err != nil || len(before) != 1 {
		t.Fatalf("failure changed queue: %+v %v", before, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	artifacts, err = artifactstore.New(dir, store)
	if err != nil {
		t.Fatal(err)
	}
	service = &Service{store: store, artifacts: artifacts, workspaceRoot: workspace}
	for id, prompt := range prompts {
		input, err := store.AgentInboxItem(ctx, owner, "input-"+id)
		if err != nil || input.Content != prompt {
			t.Fatalf("attachment input lost on restart: %+v %v", input, err)
		}
		again, err := service.PrepareConversationInputs(ctx, owner, id, "inspect", []string{item.ID})
		if err != nil || again != prompt {
			t.Fatalf("restart did not verify identical input: %s %v", again, err)
		}
	}
	path := filepath.Join(executionTaskInputDir(filepath.Join(workspace, ".o-task-inputs"), "conversation-plain"), taskInputName(item.ID, item.FileName))
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("tampered"), 0o600); err != nil {
		t.Fatal(err)
	}
	if bad, err := service.PrepareConversationInputs(ctx, owner, "plain", "inspect", []string{item.ID}); err == nil || bad != "" {
		t.Fatal("tampered cache accepted")
	}
}
