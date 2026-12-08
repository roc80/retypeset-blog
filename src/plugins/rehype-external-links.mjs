import { visit } from 'unist-util-visit'

export function rehypeExternalLinks({ siteURL = '' } = {}) {
  // 站内域名（含绝对链接写法的）不加外链属性
  const ownHost = siteURL
    ? new URL(siteURL).host.toLowerCase()
    : ''

  return (tree) => {
    visit(tree, 'element', (node) => {
      if (node.tagName === 'a' && node.properties?.href) {
        const href = String(node.properties.href)
        if (!/^(?:https?:|\/\/)/.test(href)) {
          return
        }

        if (ownHost) {
          try {
            if (new URL(href).host.toLowerCase() === ownHost) {
              return
            }
          }
          catch {
            return
          }
        }

        node.properties.target = '_blank'
        node.properties.rel = ['nofollow', 'noopener', 'noreferrer', 'external']
      }
    })
  }
}
