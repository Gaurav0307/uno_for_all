package unoforall

import "embed"

//go:generate go run gen_assets.go

// PublicFS embeds the frontend static and PWA assets.
//
//go:embed assets/public
var PublicFS embed.FS

// UnoEngineJS embeds the shared client-side UNO engine for offline solo play.
//
//go:embed assets/unoEngine.js
var UnoEngineJS []byte
