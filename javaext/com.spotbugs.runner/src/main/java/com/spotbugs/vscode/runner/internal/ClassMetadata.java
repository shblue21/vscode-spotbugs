package com.spotbugs.vscode.runner.internal;

import org.apache.bcel.Const;
import org.apache.bcel.classfile.EnclosingMethod;
import org.apache.bcel.classfile.InnerClass;
import org.apache.bcel.classfile.InnerClasses;
import org.apache.bcel.classfile.JavaClass;

/** Only the facts needed for source selection, without retaining the class's constant pool. */
final class ClassMetadata {
    final String sourceFile;
    final String className;
    final String enclosingClass;

    ClassMetadata(JavaClass bytecode) {
        sourceFile = SourcePathPolicy.sourceFileName(bytecode.getSourceFileName());
        className = bytecode.getClassName();
        enclosingClass = enclosingClassName(bytecode);
    }

    // A '$' can also occur in a top-level type name.
    private static String enclosingClassName(JavaClass bytecode) {
        EnclosingMethod enclosing = bytecode.getAttribute(Const.ATTR_ENCLOSING_METHOD);
        if (enclosing != null) {
            return className(bytecode, enclosing.getEnclosingClassIndex());
        }

        InnerClasses nested = bytecode.getAttribute(Const.ATTR_INNER_CLASSES);
        if (nested == null) return null;

        for (InnerClass entry : nested.getInnerClasses()) {
            if (entry.getOuterClassIndex() != 0
                    && bytecode.getClassName().equals(className(bytecode, entry.getInnerClassIndex()))) {
                return className(bytecode, entry.getOuterClassIndex());
            }
        }
        return null;
    }

    private static String className(JavaClass bytecode, int index) {
        return bytecode.getConstantPool().getConstantString(index, Const.CONSTANT_Class).replace('/', '.');
    }
}
