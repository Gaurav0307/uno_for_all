//go:build ignore

// Command gen_assets syncs ../public and ../src/unoEngine.js into ./assets
// so go:embed can bundle them cleanly inside the standalone golang/ module.
package main

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

func main() {
	dstPublic := filepath.Join("assets", "public")
	if err := os.RemoveAll(dstPublic); err != nil {
		fatalf("remove %s: %v", dstPublic, err)
	}
	if err := copyDir(filepath.Join("..", "public"), dstPublic); err != nil {
		fatalf("copy public assets: %v", err)
	}
	if err := copyFile(filepath.Join("..", "src", "unoEngine.js"), filepath.Join("assets", "unoEngine.js")); err != nil {
		fatalf("copy unoEngine.js: %v", err)
	}
	fmt.Println("Synced embedded assets into golang/assets/")
}

func copyDir(srcRoot, dstRoot string) error {
	return filepath.WalkDir(srcRoot, func(srcPath string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(srcRoot, srcPath)
		if err != nil {
			return err
		}
		dstPath := filepath.Join(dstRoot, rel)
		if d.IsDir() {
			return os.MkdirAll(dstPath, 0o755)
		}
		return copyFile(srcPath, dstPath)
	})
}

func copyFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()

	_, err = io.Copy(out, in)
	return err
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}
