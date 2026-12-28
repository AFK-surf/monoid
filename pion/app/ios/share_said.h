// What the share extension decides of what is shared (share_said.m).
#import <Foundation/Foundation.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

BOOL mb_share_link_said(NSString *text, NSString *url);
NSString *mb_share_text(NSDictionary<NSNumber *, id> *parts);
BOOL mb_share_needs_jpeg_name(NSString *name, UTType *encoded);
// Copy the file within the callback, while the provider still has it.
void mb_share_load_file(NSItemProvider *p, void (^loaded)(NSURL *, UTType *, NSError *));
