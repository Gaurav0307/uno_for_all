.PHONY: start test-node sync-assets build-go test-go test-all cross-build

start:
	node server.js

test-node:
	node --test tests/*.test.js

sync-assets:
	cd golang && go generate .

build-go: sync-assets
	cd golang && CGO_ENABLED=0 go build -ldflags="-s -w" -o uno-server ./cmd/server

test-go: sync-assets
	cd golang && CGO_ENABLED=0 go test -count=1 ./...

test-all: test-node test-go

cross-build: sync-assets
	mkdir -p golang/dist
	cd golang && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o dist/uno-server-linux-amd64 ./cmd/server
	cd golang && CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -ldflags="-s -w" -o dist/uno-server-windows-amd64.exe ./cmd/server
	cd golang && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -ldflags="-s -w" -o dist/uno-server-darwin-arm64 ./cmd/server
