"""Render the Vaultline mark. Requires Pillow."""
from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1]
assets = root / 'assets/images'
navy, mint, light = '#10242D', '#59D8AF', '#DDF8EB'
shape = [(251, 335), (345, 335), (510, 627), (675, 335), (773, 335), (552, 727), (468, 727)]
bar = [(417, 335), (607, 335), (562, 410), (461, 410)]

def render(background=None, mono=False, size=1024):
    scale = 2
    im = Image.new('RGBA', (1024 * scale, 1024 * scale), background or (0, 0, 0, 0))
    draw = ImageDraw.Draw(im)
    for points, color in [(shape, '#FFFFFF' if mono else mint), (bar, '#FFFFFF' if mono else light)]:
        draw.polygon([(x * scale, y * scale) for x, y in points], fill=color)
    return im.resize((size, size), Image.Resampling.LANCZOS)

assets.mkdir(parents=True, exist_ok=True)
render(navy).save(assets / 'icon.png')
render().save(assets / 'adaptive-vaultline-foreground.png')
render(mono=True).save(assets / 'adaptive-vaultline-monochrome.png')
render().save(assets / 'splash-icon.png')
def path(points):
    return 'M' + ' L'.join(f'{x} {y}' for x, y in points) + ' Z'
svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" rx="230" fill="{navy}"/><path d="{path(shape)}" fill="{mint}"/><path d="{path(bar)}" fill="{light}"/></svg>\n'
(assets / 'vaultline-mark.svg').write_text(svg)
(root / 'landing/assets/vaultline-mark.svg').write_text(svg)
(root / 'landing/favicon.svg').write_text(svg)
